package dev.coopcode.mobile;

import android.app.*;
import android.content.*;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import java.net.URI;
import java.net.URLDecoder;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

public final class MainActivity extends Activity {
  final PhoneChrome ui = new PhoneChrome(this);
  private LinearLayout toolbar;
  private View navLine;
  private boolean keyboardOpen;
  private String phoneStyles;
  private static final int ATTACH = 71, SAVE = 72;
  private static final int[] LABELS = {
    R.string.chats, R.string.files, R.string.usage, R.string.settings
  };
  private static final int[] ICONS = {
    R.drawable.ic_chats, R.drawable.ic_files, R.drawable.ic_usage, R.drawable.ic_settings
  };
  final ExecutorService io = Executors.newFixedThreadPool(3);
  FrameLayout content;
  DownloadProgress downloads;
  LinearLayout nav, layout;
  private final TextView[] tabs = new TextView[4];
  Desktop desktop;
  private WebView chat, auxiliary;
  private String auxiliaryPath;
  private boolean connected;
  private boolean fileFromChat;
  private int active, generation;
  FilesPane files;
  private ValueCallback<Uri[]> attachment;
  private String agent;

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    layout = column();
    layout.setBackgroundColor(getColor(R.color.canvas));
    boolean night =
        (getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
            == android.content.res.Configuration.UI_MODE_NIGHT_YES;
    androidx.core.view.WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
    getWindow().setStatusBarColor(android.graphics.Color.TRANSPARENT);
    getWindow().setNavigationBarColor(android.graphics.Color.TRANSPARENT);
    if (android.os.Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
    setContentView(layout);
    androidx.core.view.WindowInsetsControllerCompat bars =
        androidx.core.view.WindowCompat.getInsetsController(getWindow(), layout);
    bars.setAppearanceLightStatusBars(!night);
    bars.setAppearanceLightNavigationBars(!night);
    toolbar = column();
    layout.addView(toolbar);
    content = new FrameLayout(this);
    layout.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));
    downloads = new DownloadProgress(this);
    layout.addView(downloads, -1, -2);
    navLine = new View(this);
    navLine.setBackgroundColor(getColor(R.color.line));
    layout.addView(navLine, -1, 1);
    nav = ui.horizontal();
    nav.setBackgroundColor(getColor(R.color.nav));
    layout.addView(nav, -1, -2);
    for (int i = 0; i < tabs.length; i++) {
      final int tab = i;
      TextView t = label(getString(LABELS[i]), 12);
      t.setGravity(Gravity.CENTER);
      t.setCompoundDrawablePadding(dp(3));
      t.setMinHeight(dp(58));
      tabs[i] = t;
      t.setOnClickListener(v -> select(tab));
      t.setFocusable(true);
      nav.addView(t, new LinearLayout.LayoutParams(0, -2, 1));
    }
    androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(
        layout,
        (v, i) -> {
          androidx.core.graphics.Insets inset =
              i.getInsets(
                  androidx.core.view.WindowInsetsCompat.Type.systemBars()
                      | androidx.core.view.WindowInsetsCompat.Type.displayCutout()
                      | androidx.core.view.WindowInsetsCompat.Type.ime());
          v.setPadding(inset.left, inset.top, inset.right, inset.bottom);
          keyboardOpen = i.isVisible(androidx.core.view.WindowInsetsCompat.Type.ime());
          chromeVisibility();
          return androidx.core.view.WindowInsetsCompat.CONSUMED;
        });
    try (java.io.InputStream in = getAssets().open("phone-layout.css");
        java.util.Scanner reader = new java.util.Scanner(in, "UTF-8")) {
      phoneStyles = reader.useDelimiter("\\A").next();
    } catch (java.io.IOException e) {
      throw new IllegalStateException(e);
    }
    agent = WebSettings.getDefaultUserAgent(this);
    String origin = getPreferences(0).getString("computer", null);
    if (origin != null) desktop = new Desktop(origin, agent);
    files = new FilesPane(this);
    if (desktop == null) pairing(0);
    else verify(null);
  }

  int dp(float dp) {
    return Math.round(dp * getResources().getDisplayMetrics().density);
  }

  LinearLayout column() {
    LinearLayout l = new LinearLayout(this);
    l.setOrientation(LinearLayout.VERTICAL);
    return l;
  }

  TextView label(String s, int sp) {
    TextView t = new TextView(this);
    t.setText(s);
    t.setTextSize(sp);
    t.setTextColor(getColor(R.color.ink));
    return t;
  }

  TextView heading(String s) {
    TextView t = label(s, 26);
    t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
    return t;
  }

  Button action(int res, Runnable run) {
    Button b = new Button(this);
    boolean primary = res == R.string.scan;
    b.setAllCaps(false);
    b.setText(res);
    b.setTextSize(15);
    b.setTextColor(
        new android.content.res.ColorStateList(
            new int[][] {new int[] {-android.R.attr.state_enabled}, new int[] {}},
            new int[] {
              getColor(R.color.muted), getColor(primary ? R.color.on_primary : R.color.ink)
            }));
    b.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    b.setLetterSpacing(0);
    b.setMinWidth(dp(44));
    b.setMinHeight(dp(48));
    b.setStateListAnimator(null);
    b.setPadding(dp(14), dp(7), dp(14), dp(7));
    b.setBackground(ui.press(ui.surface(primary ? R.color.primary : R.color.card, 12, !primary)));
    b.setOnClickListener(v -> run.run());
    return b;
  }

  LinearLayout page() {
    ScrollView scroll = new ScrollView(this);
    scroll.setFillViewport(true);
    LinearLayout body = column();
    body.setPadding(dp(18), dp(20), dp(18), dp(16));
    scroll.addView(body);
    show(scroll);
    return body;
  }

  void gap(LinearLayout l, int height) {
    l.addView(new Space(this), 1, dp(height));
  }

  void show(View v) {
    if (v.getParent() != null) ((ViewGroup) v.getParent()).removeView(v);
    content.removeAllViews();
    content.addView(v);
  }

  void notifyUser(int res) {
    Toast.makeText(this, res, Toast.LENGTH_LONG).show();
  }

  private void chromeVisibility() {
    int visible = connected && !keyboardOpen ? View.VISIBLE : View.GONE;
    nav.setVisibility(visible);
    navLine.setVisibility(visible);
    toolbar.setVisibility(visible);
  }

  private void styleNav() {
    chromeVisibility();
    for (int i = 0; i < tabs.length; i++) {
      boolean chosen = i == active;
      int tint = chosen ? R.color.accent_ink : R.color.muted;
      TextView tab = tabs[i];
      tab.setSelected(chosen);
      tab.setTextColor(getColor(tint));
      tab.setGravity(Gravity.CENTER);
      tab.setTypeface(
          Typeface.create(chosen ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
      tab.setPadding(dp(2), dp(7), dp(2), dp(6));
      tab.setCompoundDrawables(null, ui.glyph(ICONS[i], tint, 21), null, null);
      tab.setBackground(
          new android.graphics.drawable.InsetDrawable(
              ui.press(chosen ? ui.surface(R.color.tint, 13, false) : null),
              dp(5),
              dp(4),
              dp(5),
              dp(4)));
    }
  }

  private void pairing(int message) {
    connected = false;
    styleNav();
    LinearLayout p = page();
    p.setPadding(dp(20), 0, dp(20), dp(20));
    LinearLayout brand = ui.brandBar(null, null);
    brand.setPadding(0, 0, 0, 0);
    p.addView(brand);
    p.addView(new Space(this), new LinearLayout.LayoutParams(1, dp(18), 1));
    ImageView devices = new ImageView(this);
    devices.setImageResource(R.drawable.pair_devices);
    devices.setScaleType(ImageView.ScaleType.FIT_CENTER);
    devices.setBackground(ui.surface(R.color.soft, 20, false));
    devices.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    p.addView(devices, -1, dp(171));
    gap(p, 24);
    TextView title = heading(getString(R.string.connect));
    title.setTextSize(30);
    p.addView(title);
    gap(p, 8);
    TextView help = ui.secondary(getString(R.string.pair_help), 16);
    help.setLineSpacing(dp(3), 1);
    p.addView(help);
    gap(p, 20);
    if (message != 0) {
      TextView status = label(getString(message), 15);
      status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
      status.setTextColor(getColor(R.color.danger));
      p.addView(status);
      gap(p, 10);
    }
    if (desktop != null) {
      LinearLayout device = ui.horizontal();
      TextView host = ui.secondary(URI.create(desktop.origin).getHost(), 14);
      ui.ellipsize(host);
      device.addView(host, new LinearLayout.LayoutParams(0, -2, 1));
      if (message != R.string.invalid)
        device.addView(
            ui.iconButton(R.drawable.ic_refresh, R.string.retry, () -> verify(null)),
            dp(44),
            dp(44));
      device.addView(
          ui.iconButton(R.drawable.ic_disconnect, R.string.forget, this::confirmForget),
          dp(44),
          dp(44));
      p.addView(device);
      gap(p, 8);
    }
    Button scan =
        action(
            R.string.scan,
            () ->
                new IntentIntegrator(this)
                    .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                    .setBeepEnabled(false)
                    .setPrompt(getString(R.string.scan))
                    .initiateScan());
    scan.setCompoundDrawablesRelative(
        ui.glyph(R.drawable.ic_scan, R.color.on_primary, 20), null, null, null);
    p.addView(scan, -1, -2);
    gap(p, 8);
    p.addView(
        action(
            R.string.paste,
            () -> {
              EditText edit = new EditText(this);
              edit.setSingleLine(true);
              edit.setInputType(
                  android.text.InputType.TYPE_CLASS_TEXT
                      | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
              edit.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
              new AlertDialog.Builder(this)
                  .setTitle(R.string.paste)
                  .setView(edit)
                  .setNegativeButton(android.R.string.cancel, null)
                  .setPositiveButton(R.string.connect, (d, w) -> connect(edit.getText().toString()))
                  .show();
            }));
    p.addView(new Space(this), new LinearLayout.LayoutParams(1, dp(10), 1));
  }

  private void connect(String raw) {
    try {
      URI uri = Desktop.pairing(raw);
      desktop = new Desktop("https://" + uri.getHost(), agent);
      verify(URLDecoder.decode(uri.getRawFragment().substring(6), "UTF-8"));
    } catch (Exception e) {
      notifyUser(R.string.invalid);
    }
  }

  private void verify(String token) {
    final int id = ++generation;
    final Desktop server = desktop;
    connected = false;
    styleNav();
    LinearLayout p = page();
    p.setGravity(Gravity.CENTER);
    p.addView(new ProgressBar(this), dp(40), dp(40));
    p.addView(label(getString(R.string.loading), 16));
    io.execute(
        () -> {
          int problem = 0;
          try {
            if (token != null) server.pair(token);
            JSONObject session = server.session();
            if (!session.optBoolean("authenticated") || !session.optBoolean("mobileAccess"))
              problem = R.string.invalid;
          } catch (Desktop.HttpError e) {
            problem =
                (e.status == 401 || token != null && e.status == 400)
                    ? R.string.invalid
                    : R.string.offline;
          } catch (Exception e) {
            problem = R.string.offline;
          }
          final int status = problem;
          runOnUiThread(
              () -> {
                if (isDestroyed() || generation != id) return;
                if (status != 0) {
                  pairing(status);
                  return;
                }
                getPreferences(0).edit().putString("computer", server.origin).apply();
                connected = true;
                toolbar.removeAllViews();
                toolbar.addView(ui.brandBar(URI.create(server.origin).getHost(), () -> select(3)));
                ui.divider(toolbar, 0);
                select(0);
              });
        });
  }

  private void confirmForget() {
    new AlertDialog.Builder(this)
        .setTitle(R.string.forget)
        .setMessage(R.string.forget_info)
        .setNegativeButton(android.R.string.cancel, null)
        .setPositiveButton(
            R.string.forget,
            (d, w) -> {
              generation++;
              desktop = null;
              getPreferences(0).edit().remove("computer").apply();
              resetViews();
              connected = false;
              styleNav();
              CookieManager.getInstance()
                  .removeAllCookies(
                      ok -> {
                        CookieManager.getInstance().flush();
                        pairing(0);
                      });
              WebStorage.getInstance().deleteAllData();
            })
        .show();
  }

  void lostSession() {
    generation++;
    resetViews();
    pairing(R.string.invalid);
  }

  private void resetViews() {
    content.removeAllViews();
    files.reset();
    if (chat != null) {
      chat.destroy();
      chat = null;
    }
    if (auxiliary != null) {
      auxiliary.destroy();
      auxiliary = null;
    }
    auxiliaryPath = null;
  }

  private void select(int index) {
    fileFromChat = false;
    if (!connected) return;
    if (active == 1 && index != 1) files.leave();
    active = index;
    styleNav();
    if (index == 0) {
      if (chat == null) chat = browser("/");
      show(chat);
    } else if (index == 1) files.show();
    else if (index == 2) openPage("/usage");
    else {
      LinearLayout p = page();
      p.addView(heading(getString(R.string.settings)));
      gap(p, 18);
      LinearLayout device = ui.card(), detail = ui.horizontal();
      detail.setPadding(dp(16), dp(19), dp(16), dp(19));
      device.addView(detail);
      ImageView screen = ui.image(R.drawable.ic_computer, R.color.accent_ink, 24);
      screen.setPadding(dp(10), dp(10), dp(10), dp(10));
      screen.setBackground(ui.surface(R.color.tint, 12, false));
      detail.addView(screen, dp(44), dp(44));
      LinearLayout labels = column();
      labels.setPadding(dp(12), 0, 0, 0);
      String host = URI.create(desktop.origin).getHost();
      TextView machine = label(host.substring(0, host.indexOf('.')), 19);
      machine.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
      labels.addView(machine);
      TextView address = ui.secondary(host, 13);
      address.setTextIsSelectable(true);
      labels.addView(address);
      detail.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
      p.addView(device);
      gap(p, 18);
      LinearLayout actions = ui.card();
      p.addView(actions);
      ui.row(
          actions,
          R.drawable.ic_sliders,
          R.string.delegation,
          false,
          () -> openPage("/settings/api-delegation"));
      ui.divider(actions, 49);
      ui.row(
          actions,
          R.drawable.ic_settings,
          R.string.desktop_settings,
          false,
          () -> openPage("/settings"));
      gap(p, 18);
      LinearLayout remove = ui.card();
      p.addView(remove);
      ui.row(remove, R.drawable.ic_disconnect, R.string.forget, true, this::confirmForget);
    }
  }

  private void openPage(String path) {
    if (auxiliary == null) auxiliary = browser(path);
    else if (!path.equals(auxiliaryPath) || !(desktop.origin + path).equals(auxiliary.getUrl()))
      auxiliary.loadUrl(desktop.origin + path);
    auxiliaryPath = path;
    show(auxiliary);
  }

  private WebView browser(String path) {
    final String origin = desktop.origin;
    WebView w = new WebView(this);
    w.setBackgroundColor(getColor(R.color.canvas));
    WebSettings s = w.getSettings();
    s.setUserAgentString(agent + " CoopMobileFiles/1");
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setAllowFileAccess(false);
    s.setAllowContentAccess(false);
    s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    CookieManager.getInstance().setAcceptThirdPartyCookies(w, false);
    w.setWebViewClient(
        new WebViewClient() {
          @Override
          public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            if (!req.isForMainFrame()) return false;
            Uri uri = req.getUrl();
            if ((uri.getScheme() + "://" + uri.getEncodedAuthority()).equals(origin)) {
              if (!"/mobile/shared-file".equals(uri.getPath())) return false;
              if (connected && content.indexOfChild(view) >= 0 && req.hasGesture()) {
                String root = uri.getQueryParameter("root"), path = uri.getQueryParameter("path");
                boolean directory = "directory".equals(uri.getQueryParameter("kind"));
                if (root != null
                    && !root.isEmpty()
                    && path != null
                    && (directory || !path.isEmpty())) {
                  files.openLink(root, path, directory);
                  select(1);
                  fileFromChat = view == chat;
                }
              }
              return true;
            }
            if (req.hasGesture() && "https".equals(uri.getScheme())) {
              try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
              } catch (ActivityNotFoundException ignored) {
              }
            }
            return true;
          }

          @Override
          public void onReceivedError(
              WebView view, WebResourceRequest req, WebResourceError error) {
            if (req.isForMainFrame() && content.indexOfChild(view) >= 0) showConnectionError(view);
          }

          @Override
          public void onPageFinished(WebView view, String url) {
            CookieManager.getInstance().flush();
            if ((origin + "/pair").equals(url) && connected) {
              lostSession();
              return;
            }
            if (url.startsWith(origin + "/"))
              view.evaluateJavascript(
                  "(function(){if(location.origin!=="
                      + JSONObject.quote(origin)
                      + "||document.getElementById('coop-phone-layout'))return;const"
                      + " s=document.createElement('style');s.id='coop-phone-layout';s.textContent="
                      + JSONObject.quote(phoneStyles)
                      + ";document.head.appendChild(s)})()",
                  null);
          }
        });
    w.setWebChromeClient(
        new WebChromeClient() {
          @Override
          public boolean onShowFileChooser(
              WebView view, ValueCallback<Uri[]> choice, FileChooserParams params) {
            if (attachment != null) attachment.onReceiveValue(null);
            attachment = choice;
            Intent i =
                new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .setType("*/*")
                    .addCategory(Intent.CATEGORY_OPENABLE);
            i.putExtra(
                Intent.EXTRA_ALLOW_MULTIPLE,
                params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try {
              startActivityForResult(i, ATTACH);
            } catch (ActivityNotFoundException ex) {
              attachment.onReceiveValue(null);
              attachment = null;
            }
            return true;
          }
        });
    w.loadUrl(origin + path);
    return w;
  }

  private void showConnectionError(WebView web) {
    LinearLayout p = page();
    p.addView(label(getString(R.string.offline), 16));
    p.addView(
        action(
            R.string.retry,
            () -> {
              show(web);
              web.reload();
            }));
  }

  void save(String name, String mime) {
    Intent i =
        new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, name);
    startActivityForResult(i, SAVE);
  }

  @Override
  protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    IntentResult scan = IntentIntegrator.parseActivityResult(request, result, data);
    if (scan != null) {
      if (scan.getContents() != null) connect(scan.getContents());
      return;
    }
    if (request == ATTACH && attachment != null) {
      Uri[] uris = null;
      if (result == RESULT_OK && data != null) {
        if (data.getClipData() != null) {
          ClipData clip = data.getClipData();
          uris = new Uri[clip.getItemCount()];
          for (int i = 0; i < uris.length; i++) uris[i] = clip.getItemAt(i).getUri();
        } else if (data.getData() != null) uris = new Uri[] {data.getData()};
      }
      attachment.onReceiveValue(uris);
      attachment = null;
    } else if (request == SAVE)
      files.saveTo(result == RESULT_OK && data != null ? data.getData() : null);
  }

  @Override
  public void onBackPressed() {
    View visible = content.getChildAt(0);
    if (connected && visible instanceof WebView) {
      WebView web = (WebView) visible;
      web.evaluateJavascript(
          "!!document.querySelector('[data-slot=popover-popup][data-open],"
              + " [data-slot=sheet-popup][data-open], [data-slot=menu-popup][data-open],"
              + " [data-slot=dialog-popup][data-open]')",
          value -> {
            if (isDestroyed() || content.getChildAt(0) != web) return;
            if ("true".equals(value)) {
              web.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ESCAPE));
              web.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ESCAPE));
            } else leavePage();
          });
    } else leavePage();
  }

  private void leavePage() {
    if (connected && active == 1 && fileFromChat) {
      select(0);
      return;
    }
    if (connected && active == 1 && files.back()) return;
    if (connected && active == 3 && auxiliary != null && content.indexOfChild(auxiliary) >= 0) {
      select(3);
      return;
    }
    if (connected && active != 0) {
      select(0);
      return;
    }
    if (connected && chat != null && chat.canGoBack()) {
      chat.goBack();
      return;
    }
    super.onBackPressed();
  }

  @Override
  protected void onRestart() {
    super.onRestart();
    if (!connected) return;
    final Desktop server = desktop;
    final int id = generation;
    io.execute(
        () -> {
          try {
            if (!server.session().optBoolean("mobileAccess"))
              runOnUiThread(
                  () -> {
                    if (!isDestroyed() && generation == id) lostSession();
                  });
          } catch (Exception ignored) {
            // A network interruption is recoverable with the existing phone session.
          }
        });
  }

  @Override
  protected void onPause() {
    super.onPause();
    files.pause();
    CookieManager.getInstance().flush();
  }

  @Override
  protected void onDestroy() {
    generation++;
    resetViews();
    io.shutdownNow();
    super.onDestroy();
  }
}
