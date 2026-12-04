package dev.coopcode.mobile;

import android.webkit.CookieManager;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.json.JSONException;
import org.json.JSONObject;

/** Only talks to the paired HTTPS origin. Redirects must never carry a phone cookie. */
final class Desktop {
  private static final String FILES = "/api/mobile/files";
  static final int BLOCK = 256 * 1024;
  final String origin;
  private final String userAgent;

  Desktop(String origin, String userAgent) {
    if (!origin.matches("https://[a-z0-9-]+\\.[a-z0-9-]+\\.ts\\.net"))
      throw new IllegalArgumentException();
    this.origin = origin;
    this.userAgent = userAgent;
  }

  static URI pairing(String raw) {
    URI uri = URI.create(raw.trim());
    if (!"https".equals(uri.getScheme())
        || uri.getRawAuthority() == null
        || !uri.getRawAuthority().matches("[a-z0-9-]+\\.[a-z0-9-]+\\.ts\\.net")
        || !"/pair".equals(uri.getRawPath())
        || uri.getRawQuery() != null
        || uri.getRawFragment() == null
        || !uri.getRawFragment().matches("token=[A-Za-z0-9_%+.~-]{1,2048}"))
      throw new IllegalArgumentException();
    return uri;
  }

  static final class HttpError extends IOException {
    final int status;

    HttpError(int status) {
      super("HTTP " + status);
      this.status = status;
    }
  }

  static JSONObject fields(Object... pairs) {
    JSONObject json = new JSONObject();
    try {
      for (int i = 0; i < pairs.length; i += 2) json.put((String) pairs[i], pairs[i + 1]);
    } catch (JSONException e) {
      throw new IllegalArgumentException(e);
    }
    return json;
  }

  private byte[] request(String path, JSONObject body, int limit, boolean receiveCookie)
      throws IOException {
    HttpURLConnection c = (HttpURLConnection) new URL(origin + path).openConnection();
    try {
      c.setInstanceFollowRedirects(false);
      c.setConnectTimeout(10000);
      c.setReadTimeout(20000);
      c.setUseCaches(false);
      c.setRequestProperty("User-Agent", userAgent);
      c.setRequestProperty("Origin", origin);
      String cookie = CookieManager.getInstance().getCookie(origin);
      if (cookie != null) c.setRequestProperty("Cookie", cookie);
      if (body != null) {
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json");
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        c.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream out = c.getOutputStream()) {
          out.write(bytes);
        }
      }
      int status = c.getResponseCode();
      if (status < 200 || status >= 300) throw new HttpError(status);
      if (receiveCookie) {
        for (Map.Entry<String, List<String>> entry : c.getHeaderFields().entrySet()) {
          if ("Set-Cookie".equalsIgnoreCase(entry.getKey())) {
            for (String header : entry.getValue())
              CookieManager.getInstance().setCookie(origin, header);
          }
        }
        CookieManager.getInstance().flush();
      }
      try (InputStream in = c.getInputStream();
          ByteArrayOutputStream out = new ByteArrayOutputStream()) {
        byte[] buffer = new byte[16384];
        int n;
        while ((n = in.read(buffer)) != -1) {
          if (out.size() + n > limit) throw new IOException("Response exceeds limit");
          out.write(buffer, 0, n);
        }
        return out.toByteArray();
      }
    } finally {
      c.disconnect();
    }
  }

  void pair(String token) throws IOException {
    request("/api/auth/browser-session", fields("credential", token), 65536, true);
  }

  JSONObject session() throws Exception {
    return json(request("/api/auth/session", null, 65536, false));
  }

  private static JSONObject json(byte[] bytes) throws JSONException {
    return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
  }

  JSONObject list(String root, String path) throws Exception {
    return json(
        request(
            FILES,
            fields("action", root == null ? "roots" : "list", "root", root, "path", path),
            8 * 1024 * 1024,
            false));
  }

  RemoteFile open(String root, String path) throws Exception {
    try {
      JSONObject stat =
          json(request(FILES, fields("action", "stat", "root", root, "path", path), 65536, false));
      return new RemoteFile(root, path, stat.getLong("size"), stat.getString("revision"), null);
    } catch (HttpError e) {
      if (e.status != 400) throw e;
      byte[] data =
          request(
              FILES, fields("action", "read", "root", root, "path", path), 16 * 1024 * 1024, false);
      return new RemoteFile(root, path, data.length, null, data);
    }
  }

  final class RemoteFile extends android.media.MediaDataSource {
    final String root, path;
    final long size;
    private final String revision;
    private byte[] cached;
    private long base;
    private volatile boolean closed;

    RemoteFile(String root, String path, long size, String revision, byte[] legacy)
        throws IOException {
      if (size < 0) throw new IOException("Invalid file size");
      this.root = root;
      this.path = path;
      this.size = size;
      this.revision = revision;
      this.cached = legacy;
    }

    String name() {
      return path.substring(path.lastIndexOf('/') + 1);
    }

    @Override
    public long getSize() {
      return size;
    }

    @Override
    public synchronized int readAt(long position, byte[] buffer, int offset, int length)
        throws IOException {
      if (closed || position < 0) throw new IOException("File unavailable");
      if (length == 0) return 0;
      if (position >= size) return -1;
      if (cached == null || position < base || position >= base + cached.length) {
        int count = (int) Math.min(BLOCK, size - position);
        byte[] next =
            request(
                FILES,
                fields(
                    "action",
                    "chunk",
                    "root",
                    root,
                    "path",
                    path,
                    "offset",
                    position,
                    "length",
                    count,
                    "revision",
                    Objects.requireNonNull(revision)),
                count,
                false);
        if (next.length != count || closed) throw new IOException("Incomplete read");
        base = position;
        cached = next;
      }
      int start = (int) (position - base);
      int count = Math.min(length, cached.length - start);
      System.arraycopy(cached, start, buffer, offset, count);
      return count;
    }

    RemoteFile duplicate() throws IOException {
      if (closed) throw new IOException("File unavailable");
      return new RemoteFile(root, path, size, revision, revision == null ? cached : null);
    }

    void copy(OutputStream out, java.util.function.LongConsumer progress) throws IOException {
      byte[] bytes = new byte[BLOCK];
      long pos = 0;
      while (pos < size) {
        int count = readAt(pos, bytes, 0, (int) Math.min(BLOCK, size - pos));
        out.write(bytes, 0, count);
        pos += count;
        if (progress != null) progress.accept(pos);
      }
    }

    byte[] readAll(int limit) throws IOException {
      if (size > limit) throw new IOException("File too large for inline preview");
      ByteArrayOutputStream out = new ByteArrayOutputStream((int) size);
      copy(out, null);
      return out.toByteArray();
    }

    @Override
    public void close() {
      closed = true;
    }
  }
}
