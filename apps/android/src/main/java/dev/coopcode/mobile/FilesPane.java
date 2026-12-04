package dev.coopcode.mobile;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Typeface;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.text.format.Formatter;
import android.view.*;
import android.webkit.MimeTypeMap;
import android.widget.*;
import java.io.*;
import java.util.*;
import org.json.*;

final class FilesPane {
  private final MainActivity a;
  private String root;
  private final ArrayList<String> parts = new ArrayList<>();
  private boolean selected;
  private final ArrayDeque<Position> parents = new ArrayDeque<>();
  private Position position = new Position("", 0, 0);
  private ListView currentList;
  private EditText search;

  private static final class Position {
    final String query;
    final int index, top;

    Position(String q, int i, int t) {
      query = q;
      index = i;
      top = t;
    }
  }

  private Position listPosition() {
    if (currentList == null) return position;
    View first = currentList.getChildAt(0);
    return new Position(
        search.getText().toString(),
        currentList.getFirstVisiblePosition(),
        first == null ? 0 : first.getTop());
  }

  private void enter(JSONObject entry) {
    parents.push(listPosition());
    currentList = null;
    search = null;
    position = new Position("", 0, 0);
    if (root == null) root = entry.optString("name");
    else {
      parts.add(entry.optString("name"));
      selected = !entry.optBoolean("directory");
    }
    show();
  }

  private void ancestor(int depth) {
    currentList = null;
    search = null;
    int current = root == null ? 0 : parts.size() + 1;
    while (current > depth) {
      if (parts.isEmpty()) root = null;
      else parts.remove(parts.size() - 1);
      position = parents.isEmpty() ? new Position("", 0, 0) : parents.pop();
      current--;
    }
    selected = false;
    show();
  }

  private static String basename(String name) {
    String tidy = name.replace((char) 92, '/');
    int end = tidy.length();
    while (end > 1 && tidy.charAt(end - 1) == '/') end--;
    int slash = tidy.lastIndexOf('/', end - 1);
    return slash + 1 < end ? tidy.substring(slash + 1, end) : name;
  }

  private void breadcrumbs(LinearLayout page) {
    HorizontalScrollView scroll = new HorizontalScrollView(a);
    scroll.setHorizontalScrollBarEnabled(false);
    LinearLayout trail = a.ui.horizontal();
    scroll.addView(trail);
    page.addView(scroll, -1, -2);
    int depth = root == null ? 0 : parts.size() + 1;
    for (int i = 0; i <= depth; i++) {
      if (i > 0)
        trail.addView(a.ui.image(R.drawable.ic_chevron, R.color.muted, 12), a.dp(12), a.dp(12));
      String name =
          i == 0 ? a.getString(R.string.shared) : i == 1 ? basename(root) : parts.get(i - 2);
      TextView crumb = a.ui.secondary(name, 13);
      a.ui.ellipsize(crumb);
      crumb.setMaxWidth(a.dp(178));
      crumb.setMinHeight(a.dp(44));
      crumb.setGravity(Gravity.CENTER_VERTICAL);
      crumb.setPadding(a.dp(4), 0, a.dp(4), 0);
      if (i < depth) {
        int target = i;
        crumb.setFocusable(true);
        crumb.setBackground(a.ui.press(null));
        crumb.setOnClickListener(v -> ancestor(target));
      } else crumb.setTextColor(a.getColor(R.color.ink));
      trail.addView(crumb);
    }
    scroll.post(() -> scroll.fullScroll(View.FOCUS_RIGHT));
  }

  private int version;
  private Desktop.RemoteFile file, pendingSave;
  private boolean openAfterSave;
  private final Set<Desktop.RemoteFile> transfers = new HashSet<>();
  private FilePreview preview;

  FilesPane(MainActivity a) {
    this.a = a;
  }

  void show() {
    leave();
    final int id = version;
    String path = String.join("/", parts), base = root;
    Desktop server = a.desktop;
    LinearLayout page = a.column();
    page.setPadding(a.dp(16), a.dp(10), a.dp(16), 0);
    a.show(page);
    LinearLayout bar = a.ui.horizontal();
    page.addView(bar);
    if (root != null)
      bar.addView(
          a.ui.iconButton(R.drawable.ic_back, R.string.back, this::back), a.dp(44), a.dp(48));
    String title =
        parts.isEmpty()
            ? (root == null ? a.getString(R.string.files) : basename(root))
            : parts.get(parts.size() - 1);
    TextView heading = a.heading(title);
    if (selected) heading.setTextSize(20);
    a.ui.ellipsize(heading);
    heading.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
    bar.addView(heading, new LinearLayout.LayoutParams(0, -2, 1));
    if (!selected)
      bar.addView(
          a.ui.iconButton(R.drawable.ic_refresh, R.string.refresh, this::show), a.dp(48), a.dp(48));
    breadcrumbs(page);
    ProgressBar busy = new ProgressBar(a);
    page.addView(busy, a.dp(36), a.dp(36));
    final boolean openFile = selected;
    a.io.execute(
        () -> {
          try {
            if (openFile) {
              Desktop.RemoteFile opened = server.open(base, path);
              a.runOnUiThread(
                  () -> {
                    if (!current(id)) {
                      opened.close();
                      return;
                    }
                    page.removeView(busy);
                    file = opened;
                    String type = extension(opened.name()).toUpperCase(Locale.ROOT);
                    TextView size =
                        a.ui.secondary(
                            (type.isEmpty() ? "" : type + "  ·  ")
                                + Formatter.formatFileSize(a, opened.size),
                            13);
                    page.addView(size);
                    a.gap(page, 8);
                    bar.addView(
                        a.ui.iconButton(R.drawable.ic_save, R.string.save, () -> beginSave(false)),
                        a.dp(44),
                        a.dp(48));
                    ImageButton more =
                        a.ui.iconButton(R.drawable.ic_more, R.string.actions, () -> {});
                    more.setOnClickListener(
                        v -> {
                          PopupMenu menu = new PopupMenu(a, more);
                          menu.getMenu()
                              .add(R.string.open_with)
                              .setOnMenuItemClickListener(
                                  item -> {
                                    beginSave(true);
                                    return true;
                                  });
                          menu.getMenu()
                              .add(R.string.refresh)
                              .setOnMenuItemClickListener(
                                  item -> {
                                    show();
                                    return true;
                                  });
                          menu.show();
                        });
                    bar.addView(more, a.dp(44), a.dp(48));
                    preview =
                        new FilePreview(a, opened, page, () -> current(id), () -> beginSave(true));
                    preview.show();
                  });
            } else {
              JSONArray entries = server.list(base, path).getJSONArray("entries");
              ArrayList<JSONObject> items = new ArrayList<>();
              for (int i = 0; i < entries.length(); i++) items.add(entries.getJSONObject(i));
              a.runOnUiThread(
                  () -> {
                    if (current(id)) {
                      page.removeView(busy);
                      listing(page, items);
                    }
                  });
            }
          } catch (Exception e) {
            a.runOnUiThread(
                () -> {
                  if (!current(id)) return;
                  if (e instanceof Desktop.HttpError && ((Desktop.HttpError) e).status == 401) {
                    a.lostSession();
                    return;
                  }
                  page.removeView(busy);
                  page.addView(a.label(a.getString(R.string.unavailable), 16));
                });
          }
        });
  }

  private boolean current(int id) {
    return id == version && !a.isDestroyed();
  }

  private void listing(LinearLayout page, List<JSONObject> items) {
    if (items.isEmpty()) {
      page.addView(a.label(a.getString(R.string.empty), 16));
      return;
    }
    Position restore = position;
    LinearLayout field = a.ui.horizontal();
    field.setBackground(a.ui.surface(R.color.soft, 12, false));
    field.setPadding(a.dp(12), 0, 0, 0);
    field.addView(a.ui.image(R.drawable.ic_search, R.color.muted, 18), a.dp(18), a.dp(18));
    search = new EditText(a);
    search.setSingleLine();
    search.setTextSize(15);
    search.setHint(R.string.search_files);
    search.setTextColor(a.getColor(R.color.ink));
    search.setHintTextColor(a.getColor(R.color.muted));
    search.setBackground(null);
    search.setPadding(a.dp(10), 0, a.dp(6), 0);
    search.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH);
    field.addView(search, new LinearLayout.LayoutParams(0, a.dp(46), 1));
    ImageButton clear =
        a.ui.iconButton(R.drawable.ic_clear, R.string.clear_search, () -> search.setText(""));
    field.addView(clear, a.dp(44), a.dp(46));
    page.setFocusableInTouchMode(true);
    page.addView(field, -1, -2);
    page.requestFocus();
    a.gap(page, 12);
    ListView list = new ListView(a);
    currentList = list;
    list.setDivider(new android.graphics.drawable.ColorDrawable(a.getColor(R.color.line)));
    list.setDividerHeight(1);
    list.setBackground(a.ui.surface(R.color.card, 14, true));
    list.setClipToOutline(true);
    list.setPadding(a.dp(1), a.dp(1), a.dp(1), a.dp(1));
    list.setVerticalScrollBarEnabled(false);
    page.addView(list, -1, -2);
    TextView noResults = a.ui.secondary(a.getString(R.string.no_matches), 15);
    noResults.setGravity(Gravity.CENTER);
    noResults.setPadding(0, a.dp(20), 0, 0);
    page.addView(noResults);
    ArrayList<JSONObject> visible = new ArrayList<>(items);
    BaseAdapter adapter =
        new BaseAdapter() {
          public int getCount() {
            return visible.size();
          }

          public JSONObject getItem(int i) {
            return visible.get(i);
          }

          public long getItemId(int i) {
            return i;
          }

          public View getView(int i, View recycled, ViewGroup parent) {
            EntryRow row = recycled instanceof EntryRow ? (EntryRow) recycled : new EntryRow();
            row.bind(getItem(i));
            return row;
          }
        };
    list.setAdapter(adapter);
    list.setEmptyView(noResults);
    search.addTextChangedListener(
        new android.text.TextWatcher() {
          public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

          public void onTextChanged(CharSequence input, int start, int before, int count) {
            String term = input.toString().toLowerCase(Locale.ROOT);
            clear.setVisibility(term.isEmpty() ? View.GONE : View.VISIBLE);
            visible.clear();
            for (JSONObject item : items)
              if (item.optString("name").toLowerCase(Locale.ROOT).contains(term)) visible.add(item);
            adapter.notifyDataSetChanged();
          }

          public void afterTextChanged(android.text.Editable input) {}
        });
    search.setText(restore.query);
    search.setSelection(restore.query.length());
    list.setSelectionFromTop(restore.index, restore.top);
    list.setOnItemClickListener((p, v, pos, id) -> enter(visible.get(pos)));
  }

  private final class EntryRow extends LinearLayout {
    final ImageView glyph;
    final TextView name, detail, kind;
    final ImageView arrow;

    EntryRow() {
      super(a);
      setGravity(Gravity.CENTER_VERTICAL);
      setMinimumHeight(a.dp(60));
      setPadding(a.dp(12), a.dp(7), a.dp(10), a.dp(7));
      glyph = new ImageView(a);
      glyph.setPadding(a.dp(8), a.dp(8), a.dp(8), a.dp(8));
      addView(glyph, a.dp(36), a.dp(36));
      LinearLayout labels = a.column();
      labels.setPadding(a.dp(12), 0, a.dp(8), 0);
      addView(labels, new LayoutParams(0, -2, 1));
      name = a.label("", 16);
      a.ui.ellipsize(name);
      name.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
      labels.addView(name);
      detail = a.ui.secondary("", 12);
      a.ui.ellipsize(detail);
      detail.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
      labels.addView(detail);
      kind = a.ui.secondary("", 12);
      kind.setMaxWidth(a.dp(54));
      a.ui.ellipsize(kind);
      addView(kind);
      arrow = a.ui.image(R.drawable.ic_chevron, R.color.muted, 13);
      addView(arrow, a.dp(16), a.dp(16));
    }

    void bind(JSONObject item) {
      boolean folder = item.optBoolean("directory");
      String full = item.optString("name");
      String suffix = extension(full);
      int icon = R.drawable.ic_document;
      if (folder) icon = R.drawable.ic_files;
      else if (mime(full).startsWith("image/")) icon = R.drawable.ic_image;
      else if (mime(full).startsWith("audio/") || mime(full).startsWith("video/"))
        icon = R.drawable.ic_media;
      else if (suffix.matches("ts|tsx|js|jsx|py|java|kt|rs|go|css|html|json|yaml|yml|md|sh|cpp|c"))
        icon = R.drawable.ic_code;
      glyph.setImageDrawable(a.ui.glyph(icon, folder ? R.color.accent_ink : R.color.muted, 20));
      glyph.setBackground(a.ui.surface(folder ? R.color.tint : R.color.soft, 10, false));
      String display = root == null ? basename(full) : full;
      name.setText(display);
      name.setTypeface(
          Typeface.create(folder ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
      detail.setVisibility(display.equals(full) ? GONE : VISIBLE);
      detail.setText(full);
      kind.setVisibility(folder ? GONE : VISIBLE);
      kind.setText(suffix.toUpperCase(Locale.ROOT));
      arrow.setVisibility(folder ? VISIBLE : GONE);
    }
  }

  void openLink(String sharedRoot, String path, boolean directory) {
    leave();
    parents.clear();
    position = new Position("", 0, 0);
    root = sharedRoot;
    parts.clear();
    if (!path.isEmpty()) java.util.Collections.addAll(parts, path.split("/"));
    selected = !directory;
  }

  boolean back() {
    if (root == null) return false;
    ancestor(parts.size());
    return true;
  }

  void pause() {
    if (preview != null) preview.pause();
  }

  void leave() {
    position = listPosition();
    currentList = null;
    search = null;
    version++;
    if (preview != null) {
      preview.close();
      preview = null;
    }
    if (file != null) {
      file.close();
      file = null;
    }
    pendingSave = null;
  }

  void reset() {
    leave();
    for (Desktop.RemoteFile transfer : transfers) transfer.close();
    transfers.clear();
    a.downloads.clear();
    parents.clear();
    position = new Position("", 0, 0);
    parts.clear();
    root = null;
    selected = false;
  }

  static String extension(String name) {
    int p = name.lastIndexOf('.');
    return p < 0 ? "" : name.substring(p + 1).toLowerCase(Locale.ROOT);
  }

  static String mime(String name) {
    String value = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension(name));
    return value == null ? "application/octet-stream" : value;
  }

  private void beginSave(boolean open) {
    if (file == null) return;
    pendingSave = file;
    openAfterSave = open;
    try {
      a.save(file.name(), mime(file.name()));
    } catch (ActivityNotFoundException e) {
      pendingSave = null;
      a.notifyUser(R.string.no_viewer);
    }
  }

  void saveTo(Uri dest) {
    Desktop.RemoteFile selectedFile = pendingSave;
    boolean open = openAfterSave;
    pendingSave = null;
    if (selectedFile == null || dest == null) return;
    final Desktop.RemoteFile source;
    try {
      source = selectedFile.duplicate();
    } catch (IOException e) {
      a.notifyUser(R.string.unavailable);
      return;
    }
    transfers.add(source);
    DownloadProgress.Row row = a.downloads.begin(source.name(), source.size);
    a.io.execute(
        () -> {
          boolean saved;
          try (OutputStream out = a.getContentResolver().openOutputStream(dest, "wt")) {
            if (out == null) throw new IOException();
            source.copy(out, row);
            saved = true;
          } catch (Exception e) {
            saved = false;
            try {
              DocumentsContract.deleteDocument(a.getContentResolver(), dest);
            } catch (Exception ignored) {
            }
          } finally {
            source.close();
          }
          boolean complete = saved;
          a.runOnUiThread(
              () -> {
                if (!transfers.remove(source)) return;
                a.downloads.finish(row);
                if (a.isDestroyed()) return;
                if (!complete) {
                  a.notifyUser(R.string.save_failed);
                  return;
                }
                a.notifyUser(R.string.saved);
                if (open)
                  try {
                    a.startActivity(
                        new Intent(Intent.ACTION_VIEW)
                            .setDataAndType(dest, mime(source.name()))
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                  } catch (ActivityNotFoundException e) {
                    a.notifyUser(R.string.no_viewer);
                  }
              });
        });
  }
}
