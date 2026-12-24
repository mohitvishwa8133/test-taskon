package com.taskon.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.text.InputType;
import android.text.TextUtils;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * TaskON: the dashboard page (assets/www) in one WebView, and the agent's browser tabs, each a WebView of its own,
 * kept laid out at full size behind it. "Show browser" brings the tabs to the front.
 *
 * The page's engine (engine.js) runs the agent. It reaches this activity through two bridges:
 * - TaskOnNative (a web message listener): tab requests, and each tab's DevTools connection (see DevTools.java);
 * - TaskOnFiles (a JavaScript interface, FileStore.java): synchronous reads and writes, in the app's private storage
 *   or a folder the user chose in Settings.
 * Both are given only to the dashboard page's own origin.
 */
public class MainActivity extends Activity {
    private static final String TAG = "TaskON";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String ORIGIN = "https://" + HOST;
    private static final String HOME = ORIGIN + "/index.html";
    private static final String MARKER = "data:text/html;charset=utf-8,%3Ctitle%3Etaskon-tab-";
    private static final int PICK_FILE = 42;
    private static final int PICK_FOLDER = 43;
    private static final String PREFS = "taskon";
    private static final String PREF_FOLDER = "folder";
    private static final String BAR_BACK = "Back to TaskON";

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newCachedThreadPool();
    /** One thread sends every DevTools message, so each tab gets its commands in the order they were sent. */
    private final ExecutorService sender = Executors.newSingleThreadExecutor();

    private FrameLayout root;
    private WebView ui;
    private LinearLayout panel;
    private TextView barText;
    private Button barButton;
    /** Where the user types an address, shown only while the browser is theirs (Open browser, or a sign-in). */
    private EditText address;
    private FrameLayout tabArea;
    private JavaScriptReplyProxy proxy;
    private ValueCallback<Uri[]> fileCallback;
    private FileStore store;
    /** Settings is waiting for the folder picker. */
    private Reply pendingFolder;

    /** The tabs, touched on the main thread only. */
    private final Map<Integer, Tab> tabs = new LinkedHashMap<>();
    private final Map<Integer, DevTools.Connection> connections = new ConcurrentHashMap<>();
    private int nextTabId = 1;
    private Integer activeTab;
    private boolean panelShown;
    private Integer signInTab;

    private interface LoadWaiter {
        void done(boolean ok);
    }

    private interface Reply {
        void ok(Object value);

        void fail(String message);
    }

    private static final class Tab {
        final int id;
        final Integer opener;
        WebView view;
        String targetId;
        boolean loading;
        String title = "";
        final List<LoadWaiter> waiters = new ArrayList<>();

        Tab(int id, Integer opener) {
            this.id = id;
            this.opener = opener;
        }
    }

    // --- Set-up --------------------------------------------------------------------------------------------------

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Opens the WebViews' DevTools socket, which only this app and adb can reach.
        WebView.setWebContentsDebuggingEnabled(true);
        CookieManager.getInstance().setAcceptCookie(true);

        root = new FrameLayout(this);
        panel = buildPanel();
        ui = new WebView(this);
        root.addView(panel, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(ui, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        setUpDashboard();
    }

    private LinearLayout buildPanel() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(Color.WHITE);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#0073DC"));
        int pad = dp(8);
        bar.setPadding(dp(12), pad, pad, pad);

        barText = new TextView(this);
        barText.setTextColor(Color.WHITE);
        barText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        barText.setMaxLines(2);
        barText.setEllipsize(TextUtils.TruncateAt.END);
        barText.setText("TaskON browser");
        bar.addView(barText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        barButton = new Button(this);
        barButton.setText(BAR_BACK);
        barButton.setAllCaps(false);
        barButton.setOnClickListener(v -> onBarButton());
        bar.addView(barButton, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        box.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        address = new EditText(this);
        address.setSingleLine(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setHint("Type a website address or a search, then tap Go");
        address.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        address.setSelectAllOnFocus(true);
        address.setVisibility(View.GONE);
        address.setOnEditorActionListener((v, actionId, event) -> {
            goTo(address.getText().toString());
            return true;
        });
        box.addView(address, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        tabArea = new FrameLayout(this);
        box.addView(tabArea, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        return box;
    }

    /** The address box's Go: what was typed is opened in the user's tab; words that are no address are searched. */
    private void goTo(String typed) {
        String text = typed == null ? "" : typed.trim();
        Tab tab = signInTab == null ? null : tabs.get(signInTab);
        if (text.isEmpty() || tab == null) return;
        String url;
        if (text.startsWith("http://") || text.startsWith("https://")) url = text;
        else if (text.contains(" ") || !text.contains(".")) url = "https://www.bing.com/search?q=" + Uri.encode(text);
        else url = "https://" + text;
        hideKeyboard();
        tab.loading = true;
        tab.view.loadUrl(url);
    }

    private void hideKeyboard() {
        address.clearFocus();
        InputMethodManager keyboard = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (keyboard != null) keyboard.hideSoftInputFromWindow(address.getWindowToken(), 0);
    }

    private void setUpDashboard() {
        WebSettings settings = ui.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);

        ui.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return asset(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (HOST.equals(url.getHost())) return false;
                // A link in the dashboard (a run's site, the provider's page) opens in the phone's own browser.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // The dashboard's page crashed: start it again rather than let the app close.
                Log.e(TAG, "The dashboard's renderer went away; restarting the app");
                recreate();
                return true;
            }
        });

        ui.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), PICK_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    callback.onReceiveValue(null);
                    return false;
                }
                return true;
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                Log.d(TAG, message.message() + " (" + message.sourceId() + ":" + message.lineNumber() + ")");
                return true;
            }
        });

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(ui, "TaskOnNative", Collections.singleton(ORIGIN), this::onPageMessage);
        } else {
            Toast.makeText(this, "Update Android System WebView from the Play Store: TaskON needs a newer one.",
                    Toast.LENGTH_LONG).show();
        }
        store = new FileStore(new File(getFilesDir(), "taskon"));
        // The folder chosen in Settings, if it can still be written to; otherwise the app's private storage.
        String folder = getSharedPreferences(PREFS, MODE_PRIVATE).getString(PREF_FOLDER, null);
        if (folder != null) {
            try {
                store.openFolder(this, Uri.parse(folder));
            } catch (Exception e) {
                Log.w(TAG, "The chosen folder cannot be used any more", e);
                Toast.makeText(this, "TaskON cannot reach its folder any more; it uses its own storage.", Toast.LENGTH_LONG).show();
            }
        }
        ui.addJavascriptInterface(store, "TaskOnFiles");
        ui.loadUrl(HOME);
    }

    /** The dashboard's files, from assets/www, at https://appassets.androidplatform.net/. */
    private WebResourceResponse asset(Uri url) {
        if (!HOST.equals(url.getHost())) return null;
        String path = url.getPath();
        if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
        if (path.contains("..")) return notFound();
        try {
            InputStream stream = getAssets().open("www" + path);
            WebResourceResponse response = new WebResourceResponse(mimeOf(path), "UTF-8", stream);
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            response.setResponseHeaders(headers);
            return response;
        } catch (IOException e) {
            return notFound();
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", new HashMap<>(),
                new ByteArrayInputStream(new byte[0]));
    }

    private static String mimeOf(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".json")) return "application/json";
        return "application/octet-stream";
    }

    // --- Messages from the page ----------------------------------------------------------------------------------

    private void onPageMessage(WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame,
                               JavaScriptReplyProxy replyProxy) {
        if (!isMainFrame) return;
        proxy = replyProxy;
        String data = message.getData();
        if (data == null || data.isEmpty()) return;
        if (data.charAt(0) == 'c') {
            int colon = data.indexOf(':');
            if (colon < 2) return;
            int tabId;
            try {
                tabId = Integer.parseInt(data.substring(1, colon));
            } catch (NumberFormatException e) {
                return;
            }
            String raw = data.substring(colon + 1);
            DevTools.Connection connection = connections.get(tabId);
            if (connection == null) return;
            sender.execute(() -> {
                try {
                    connection.send(raw);
                } catch (IOException ignored) {
                    // The connection is closing; its reading thread reports it.
                }
            });
            return;
        }
        JSONObject request;
        try {
            request = new JSONObject(data);
        } catch (Exception e) {
            return;
        }
        int id = request.optInt("id");
        String op = request.optString("op");
        Reply reply = new Reply() {
            boolean sent;

            @Override
            public void ok(Object value) {
                if (sent) return;
                sent = true;
                answer(id, true, value);
            }

            @Override
            public void fail(String error) {
                if (sent) return;
                sent = true;
                answer(id, false, error);
            }
        };
        try {
            handle(op, request, reply);
        } catch (Exception e) {
            reply.fail(e.getMessage() == null ? e.toString() : e.getMessage());
        }
    }

    private void handle(String op, JSONObject request, Reply reply) throws Exception {
        switch (op) {
            case "hello":
                return;
            case "tab.open": {
                String url = request.optString("url", "about:blank");
                Integer opener = request.has("opener") ? request.getInt("opener") : null;
                openTab(url, opener, reply);
                return;
            }
            case "tab.get": {
                Tab tab = tabs.get(request.optInt("tab"));
                reply.ok(tab == null ? JSONObject.NULL : info(tab));
                return;
            }
            case "tab.list": {
                JSONArray list = new JSONArray();
                for (Tab tab : tabs.values()) list.put(info(tab));
                reply.ok(list);
                return;
            }
            case "tab.load": {
                Tab tab = requireTab(request.optInt("tab"));
                long timeout = request.optLong("timeoutMs", 60000);
                String url = request.getString("url");
                Runnable timer = () -> reply.fail("No load finished within " + timeout + " ms");
                main.postDelayed(timer, timeout);
                tab.waiters.add(ok -> {
                    main.removeCallbacks(timer);
                    if (ok) reply.ok(JSONObject.NULL);
                    else reply.fail("The tab closed while loading");
                });
                tab.loading = true;
                tab.view.loadUrl(url);
                return;
            }
            case "tab.activate":
                activate(requireTab(request.optInt("tab")));
                reply.ok(JSONObject.NULL);
                return;
            case "tab.close":
                closeTab(request.optInt("tab"));
                reply.ok(JSONObject.NULL);
                return;
            case "cdp.attach":
                attach(requireTab(request.optInt("tab")), reply);
                return;
            case "cdp.detach": {
                DevTools.Connection connection = connections.remove(request.optInt("tab"));
                if (connection != null) sender.execute(connection::close);
                reply.ok(JSONObject.NULL);
                return;
            }
            case "browser.show": {
                if (request.has("tab")) {
                    Tab tab = tabs.get(request.getInt("tab"));
                    if (tab != null) activate(tab);
                }
                if (request.has("note")) barText.setText(request.getString("note"));
                showPanel();
                reply.ok(JSONObject.NULL);
                return;
            }
            case "browser.hide":
                hidePanel();
                reply.ok(JSONObject.NULL);
                return;
            case "awake":
                if (request.optBoolean("on")) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                reply.ok(JSONObject.NULL);
                return;
            case "signin.open": {
                // With no address the browser opens on an empty page and goes nowhere by itself: the user types
                // where to go in the address box.
                String url = request.optString("url", "");
                openTab(url, null, new Reply() {
                    @Override
                    public void ok(Object value) {
                        signInTab = ((JSONObject) value).optInt("tabId");
                        barText.setText(url.isEmpty() ? "Your browser: go anywhere, then tap Done" : "Sign in, then tap Done");
                        barButton.setText("Done");
                        address.setText(url);
                        address.setVisibility(View.VISIBLE);
                        showPanel();
                        if (url.isEmpty()) address.requestFocus();
                        reply.ok(JSONObject.NULL);
                    }

                    @Override
                    public void fail(String message) {
                        reply.fail(message);
                    }
                });
                return;
            }
            case "storage.info":
                reply.ok(store.info());
                return;
            case "storage.pick": {
                if (pendingFolder != null) {
                    reply.fail("The folder picker is already open.");
                    return;
                }
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                pick.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                        | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                pendingFolder = reply;
                try {
                    startActivityForResult(pick, PICK_FOLDER);
                } catch (ActivityNotFoundException e) {
                    pendingFolder = null;
                    reply.fail("This phone has no folder picker.");
                }
                return;
            }
            case "storage.reset":
                io.execute(() -> {
                    try {
                        store.usePrivate();
                        String old = getSharedPreferences(PREFS, MODE_PRIVATE).getString(PREF_FOLDER, null);
                        getSharedPreferences(PREFS, MODE_PRIVATE).edit().remove(PREF_FOLDER).apply();
                        if (old != null) {
                            try {
                                getContentResolver().releasePersistableUriPermission(Uri.parse(old),
                                        Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                            } catch (Exception ignored) {
                            }
                        }
                        JSONObject info = store.info();
                        main.post(() -> reply.ok(info));
                    } catch (Exception e) {
                        main.post(() -> reply.fail(e.getMessage() == null ? e.toString() : e.getMessage()));
                    }
                });
                return;
            case "signin.close":
                finishSignIn();
                reply.ok(JSONObject.NULL);
                return;
            default:
                reply.fail("Unknown request: " + op);
        }
    }

    private Tab requireTab(int tabId) {
        Tab tab = tabs.get(tabId);
        if (tab == null) throw new IllegalArgumentException("No such tab: " + tabId);
        return tab;
    }

    // --- Messages to the page ------------------------------------------------------------------------------------

    private void post(String text) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post(() -> post(text));
            return;
        }
        if (proxy == null) return;
        try {
            proxy.postMessage(text);
        } catch (Exception e) {
            Log.w(TAG, "Could not reach the page", e);
        }
    }

    private void answer(int id, boolean ok, Object value) {
        try {
            JSONObject message = new JSONObject();
            message.put("id", id);
            message.put("ok", ok);
            if (ok) message.put("value", value == null ? JSONObject.NULL : value);
            else message.put("error", String.valueOf(value));
            post("r" + message);
        } catch (Exception e) {
            Log.w(TAG, "Could not answer the page", e);
        }
    }

    private void event(String type, JSONObject body) {
        try {
            body.put("type", type);
            post("e" + body);
        } catch (Exception e) {
            Log.w(TAG, "Could not send an event", e);
        }
    }

    // --- Tabs ----------------------------------------------------------------------------------------------------

    private Tab newTab(Integer opener) {
        Tab tab = new Tab(nextTabId++, opener);
        tab.view = createTabView(tab);
        tabs.put(tab.id, tab);
        tabArea.addView(tab.view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        activeTab = tab.id;
        try {
            event("tab.created", new JSONObject().put("tab", info(tab)));
        } catch (Exception ignored) {
        }
        return tab;
    }

    private WebView createTabView(Tab tab) {
        WebView view = new WebView(this);
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setAllowFileAccess(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true);

        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                tab.loading = true;
                // The address box follows the user's tab as they go from page to page.
                if (signInTab != null && signInTab == tab.id && url != null && url.startsWith("http")
                        && !address.hasFocus()) {
                    address.setText(url);
                }
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                tab.loading = false;
                List<LoadWaiter> waiting = new ArrayList<>(tab.waiters);
                tab.waiters.clear();
                for (LoadWaiter waiter : waiting) waiter.done(true);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                String scheme = request.getUrl().getScheme();
                if (scheme == null) return true;
                switch (scheme) {
                    case "http":
                    case "https":
                    case "about":
                    case "data":
                    case "blob":
                    case "javascript":
                        return false;
                    default:
                        // intent:, market:, tel:, mailto: and other apps' links are not followed.
                        return true;
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                // The page crashed: the tab is closed, and the app goes on.
                Log.w(TAG, "Tab " + tab.id + " crashed");
                closeTab(tab.id);
                return true;
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onReceivedTitle(WebView v, String title) {
                tab.title = title == null ? "" : title;
            }

            @Override
            public boolean onCreateWindow(WebView v, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                // window.open and target=_blank: a new tab, as Chrome makes one.
                Tab child = newTab(tab.id);
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(child.view);
                resultMsg.sendToTarget();
                try {
                    event("nav.target", new JSONObject().put("sourceTabId", tab.id).put("tabId", child.id).put("url", ""));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onCloseWindow(WebView window) {
                closeTab(tab.id);
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                return true;
            }
        });
        return view;
    }

    /**
     * A new tab: it first loads a tiny page titled with the tab's number, so its DevTools target can be told apart
     * from the others, then the address it was opened for.
     */
    private void openTab(String url, Integer opener, Reply reply) {
        Tab tab = newTab(opener);
        boolean[] settled = {false};
        Runnable timeout = () -> {
            if (settled[0]) return;
            settled[0] = true;
            reply.fail("The new tab did not start");
        };
        main.postDelayed(timeout, 15000);
        String marker = "taskon-tab-" + tab.id;
        tab.waiters.add(ok -> io.execute(() -> {
            String target = null;
            for (int attempt = 0; attempt < 20 && target == null; attempt++) {
                try {
                    target = findTarget(marker, null, Collections.emptySet());
                } catch (Exception e) {
                    Log.w(TAG, "DevTools list failed", e);
                }
                if (target == null) sleep(150);
            }
            String found = target;
            main.post(() -> {
                if (settled[0]) return;
                settled[0] = true;
                main.removeCallbacks(timeout);
                if (!tabs.containsKey(tab.id)) {
                    reply.fail("The tab closed");
                    return;
                }
                tab.targetId = found;
                String address = url == null || url.isEmpty() ? "about:blank" : url;
                tab.loading = true;
                tab.view.loadUrl(address);
                try {
                    reply.ok(info(tab));
                } catch (Exception e) {
                    reply.fail(e.toString());
                }
            });
        }));
        tab.view.loadUrl(MARKER + marker + "%3C%2Ftitle%3E");
    }

    private void activate(Tab tab) {
        activeTab = tab.id;
        tab.view.bringToFront();
        tabArea.requestLayout();
        tabArea.invalidate();
    }

    private void closeTab(int tabId) {
        Tab tab = tabs.remove(tabId);
        if (tab == null) return;
        DevTools.Connection connection = connections.remove(tabId);
        if (connection != null) {
            sender.execute(connection::close);
            try {
                event("cdp.closed", new JSONObject().put("tab", tabId));
            } catch (Exception ignored) {
            }
        }
        List<LoadWaiter> waiting = new ArrayList<>(tab.waiters);
        tab.waiters.clear();
        for (LoadWaiter waiter : waiting) waiter.done(false);
        tabArea.removeView(tab.view);
        tab.view.stopLoading();
        tab.view.destroy();
        if (activeTab != null && activeTab == tabId) {
            activeTab = null;
            for (Tab other : tabs.values()) activeTab = other.id;
            if (activeTab != null) activate(tabs.get(activeTab));
        }
        if (signInTab != null && signInTab == tabId) finishSignIn();
        try {
            event("tab.removed", new JSONObject().put("tabId", tabId));
        } catch (Exception ignored) {
        }
    }

    private JSONObject info(Tab tab) throws Exception {
        String url = tab.view.getUrl();
        if (url == null || url.startsWith(MARKER)) url = "about:blank";
        JSONObject info = new JSONObject();
        info.put("tabId", tab.id);
        info.put("url", url);
        info.put("title", tab.title.startsWith("taskon-tab-") ? "" : tab.title);
        info.put("loading", tab.loading);
        info.put("active", activeTab != null && activeTab == tab.id);
        if (tab.opener != null) info.put("openerTabId", tab.opener);
        return info;
    }

    // --- DevTools ------------------------------------------------------------------------------------------------

    /**
     * The tab's page target: the one titled with its marker, or, for a tab a page opened (no marker), the target at
     * its address that no other tab has.
     */
    private static String findTarget(String title, String url, Set<String> taken) throws Exception {
        JSONArray targets = DevTools.targets();
        List<String> free = new ArrayList<>();
        for (int i = 0; i < targets.length(); i++) {
            JSONObject target = targets.getJSONObject(i);
            if (!"page".equals(target.optString("type"))) continue;
            String id = target.optString("id");
            String targetUrl = target.optString("url");
            if (title != null) {
                if (title.equals(target.optString("title"))) return id;
                continue;
            }
            if (taken.contains(id) || targetUrl.startsWith(ORIGIN)) continue;
            if (url != null && url.equals(targetUrl)) return id;
            free.add(id);
        }
        return title == null && free.size() == 1 ? free.get(0) : null;
    }

    private void attach(Tab tab, Reply reply) {
        if (connections.containsKey(tab.id)) {
            reply.fail("Another debugger is already attached to the tab with id: " + tab.id + ".");
            return;
        }
        String url = tab.view.getUrl();
        Set<String> taken = new HashSet<>();
        for (Tab other : tabs.values()) if (other.targetId != null && other != tab) taken.add(other.targetId);
        String known = tab.targetId;
        io.execute(() -> {
            try {
                String targetId = known != null ? known : findTarget(null, url, taken);
                if (targetId == null) throw new IOException("Cannot attach to tab " + tab.id + ": its page was not found");
                DevTools.Connection[] holder = new DevTools.Connection[1];
                holder[0] = DevTools.Connection.open(targetId, new DevTools.Listener() {
                    @Override
                    public void onMessage(String text) {
                        post("c" + tab.id + ":" + text);
                    }

                    @Override
                    public void onClosed() {
                        // Reported only when the page did not ask for it (cdp.detach removes the entry first).
                        DevTools.Connection self = holder[0];
                        if (self != null && connections.remove(tab.id, self)) {
                            try {
                                event("cdp.closed", new JSONObject().put("tab", tab.id));
                            } catch (Exception ignored) {
                            }
                        }
                    }
                });
                main.post(() -> {
                    if (!tabs.containsKey(tab.id) || holder[0].isClosed()) {
                        sender.execute(holder[0]::close);
                        reply.fail("No tab with given id: " + tab.id);
                        return;
                    }
                    tab.targetId = targetId;
                    connections.put(tab.id, holder[0]);
                    reply.ok(JSONObject.NULL);
                });
            } catch (Exception e) {
                main.post(() -> reply.fail(e.getMessage() == null ? e.toString() : e.getMessage()));
            }
        });
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    // --- The browser screen and sign-in --------------------------------------------------------------------------

    private void showPanel() {
        panel.bringToFront();
        panelShown = true;
        root.requestLayout();
        root.invalidate();
    }

    private void hidePanel() {
        ui.bringToFront();
        panelShown = false;
        root.requestLayout();
        root.invalidate();
    }

    private void onBarButton() {
        if (signInTab != null) finishSignIn();
        else hidePanel();
    }

    /** The user is done signing in: the login is saved, the sign-in tab closes, and waiting tasks may start. */
    private void finishSignIn() {
        if (signInTab == null) return;
        int tabId = signInTab;
        signInTab = null;
        CookieManager.getInstance().flush();
        closeTab(tabId);
        barButton.setText(BAR_BACK);
        barText.setText("TaskON browser");
        hideKeyboard();
        address.setVisibility(View.GONE);
        address.setText("");
        hidePanel();
        event("signin.done", new JSONObject());
    }

    // --- Activity ------------------------------------------------------------------------------------------------

    @Override
    public void onBackPressed() {
        if (panelShown) {
            hidePanel();
            return;
        }
        // Back leaves TaskON running, so a task or a schedule goes on; the app ends only when Android closes it.
        moveTaskToBack(true);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == PICK_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            fileCallback = null;
        } else if (requestCode == PICK_FOLDER && pendingFolder != null) {
            Reply reply = pendingFolder;
            pendingFolder = null;
            Uri tree = data == null ? null : data.getData();
            if (resultCode != RESULT_OK || tree == null) {
                reply.fail("No folder was chosen.");
                return;
            }
            try {
                getContentResolver().takePersistableUriPermission(tree,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } catch (Exception e) {
                reply.fail("Android did not let TaskON keep using that folder. Choose another one.");
                return;
            }
            // The files are copied into the folder, then every save goes there.
            io.execute(() -> {
                try {
                    store.useFolder(this, tree);
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(PREF_FOLDER, tree.toString()).apply();
                    JSONObject info = store.info();
                    main.post(() -> reply.ok(info));
                } catch (Exception e) {
                    main.post(() -> reply.fail(e.getMessage() == null ? e.toString() : e.getMessage()));
                }
            });
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        for (DevTools.Connection connection : connections.values()) connection.close();
        connections.clear();
        for (Tab tab : new ArrayList<>(tabs.values())) tab.view.destroy();
        tabs.clear();
        ui.destroy();
        io.shutdownNow();
        sender.shutdownNow();
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
