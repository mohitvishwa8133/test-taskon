package com.taskon.app;

import android.content.ContentResolver;
import android.content.Context;
import android.net.Uri;
import android.util.Log;
import android.webkit.JavascriptInterface;

import androidx.documentfile.provider.DocumentFile;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;

/**
 * The page's files (settings, tasks, run logs), given to the dashboard as TaskOnFiles. Names are relative paths such as
 * "tasks.json" or "runs/<id>.json".
 *
 * They are kept in the app's private storage, or in a folder the user chose in Settings (Android's folder picker, with
 * a lasting permission for that folder only). Names under "private/" (the API key) always stay in private storage,
 * so other apps that can read the chosen folder never see them.
 */
final class FileStore {
    private static final String TAG = "TaskON";
    /** The folders the page writes into, copied when the place changes. "" is the top. */
    private static final String[] FOLDERS = {"", "runs"};

    interface Place {
        String read(String name) throws IOException;

        void write(String name, String text) throws IOException;

        boolean remove(String name);

        List<String> list(String dir);

        /** What Settings shows. */
        String label();
    }

    private final Place privatePlace;
    private Place place;

    FileStore(File privateRoot) {
        this.privatePlace = new DirPlace(privateRoot);
        this.place = privatePlace;
    }

    synchronized boolean isPrivate() {
        return place == privatePlace;
    }

    synchronized JSONObject info() {
        try {
            return new JSONObject().put("kind", isPrivate() ? "app" : "folder").put("name", place.label());
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    /** Uses the app's private storage again, after copying the files there. */
    synchronized void usePrivate() throws IOException {
        switchTo(privatePlace);
    }

    /** Uses the chosen folder, after copying the files there. */
    synchronized void useFolder(Context context, Uri tree) throws IOException {
        switchTo(new TreePlace(context, tree));
    }

    /** Uses the chosen folder as it is, at start-up. */
    synchronized void openFolder(Context context, Uri tree) throws IOException {
        place = new TreePlace(context, tree);
    }

    private void switchTo(Place next) throws IOException {
        if (next == place) return;
        for (String folder : FOLDERS) {
            for (String name : place.list(folder)) {
                String path = folder.isEmpty() ? name : folder + "/" + name;
                if (!name.endsWith(".json")) continue;
                String text = place.read(path);
                if (text != null) next.write(path, text);
            }
        }
        place = next;
    }

    private static boolean validName(String name) {
        return name != null && name.matches("[A-Za-z0-9_./-]+") && !name.contains("..") && !name.startsWith("/");
    }

    private Place placeFor(String name) {
        return name.startsWith("private/") ? privatePlace : place;
    }

    @JavascriptInterface
    public synchronized String read(String name) {
        if (!validName(name)) return null;
        try {
            return placeFor(name).read(name);
        } catch (Exception e) {
            Log.w(TAG, "Could not read " + name, e);
            return null;
        }
    }

    @JavascriptInterface
    public synchronized boolean write(String name, String text) {
        if (!validName(name) || text == null) return false;
        try {
            placeFor(name).write(name, text);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "Could not save " + name, e);
            return false;
        }
    }

    @JavascriptInterface
    public synchronized boolean remove(String name) {
        if (!validName(name)) return false;
        return placeFor(name).remove(name);
    }

    @JavascriptInterface
    public synchronized String list(String dir) {
        JSONArray names = new JSONArray();
        if (dir == null || !(dir.isEmpty() || validName(dir))) return names.toString();
        for (String name : placeFor(dir).list(dir)) names.put(name);
        return names.toString();
    }

    // --- The app's private storage -------------------------------------------------------------------------------

    static final class DirPlace implements Place {
        private final File root;

        DirPlace(File root) {
            this.root = root;
            //noinspection ResultOfMethodCallIgnored
            root.mkdirs();
        }

        @Override
        public String read(String name) throws IOException {
            File file = new File(root, name);
            if (!file.isFile()) return null;
            return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        }

        /** Written to a temporary file first, so a crash mid-write never leaves half a file. */
        @Override
        public void write(String name, String text) throws IOException {
            File file = new File(root, name);
            File dir = file.getParentFile();
            if (dir != null && !dir.isDirectory() && !dir.mkdirs()) throw new IOException("Cannot make " + dir);
            File tmp = new File(file.getPath() + ".tmp");
            Files.write(tmp.toPath(), text.getBytes(StandardCharsets.UTF_8));
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        }

        @Override
        public boolean remove(String name) {
            File file = new File(root, name);
            return !file.exists() || file.delete();
        }

        @Override
        public List<String> list(String dir) {
            List<String> names = new ArrayList<>();
            File[] children = (dir.isEmpty() ? root : new File(root, dir)).listFiles();
            if (children != null) for (File child : children) if (child.isFile()) names.add(child.getName());
            return names;
        }

        @Override
        public String label() {
            return "TaskON's private storage";
        }
    }

    // --- A folder the user chose ---------------------------------------------------------------------------------

    static final class TreePlace implements Place {
        private final ContentResolver resolver;
        private final DocumentFile root;

        TreePlace(Context context, Uri tree) throws IOException {
            this.resolver = context.getContentResolver();
            this.root = DocumentFile.fromTreeUri(context, tree);
            if (root == null || !root.isDirectory() || !root.canWrite()) {
                throw new IOException("TaskON cannot write to that folder. Choose another one.");
            }
        }

        private DocumentFile folder(String path, boolean create) {
            DocumentFile dir = root;
            if (path.isEmpty()) return dir;
            for (String part : path.split("/")) {
                DocumentFile next = dir.findFile(part);
                if (next == null) {
                    if (!create) return null;
                    next = dir.createDirectory(part);
                    if (next == null) return null;
                } else if (!next.isDirectory()) {
                    return null;
                }
                dir = next;
            }
            return dir;
        }

        private static String parentOf(String name) {
            int slash = name.lastIndexOf('/');
            return slash < 0 ? "" : name.substring(0, slash);
        }

        private static String leafOf(String name) {
            return name.substring(name.lastIndexOf('/') + 1);
        }

        @Override
        public String read(String name) throws IOException {
            DocumentFile dir = folder(parentOf(name), false);
            DocumentFile file = dir == null ? null : dir.findFile(leafOf(name));
            if (file == null || !file.isFile()) return null;
            try (InputStream in = resolver.openInputStream(file.getUri())) {
                if (in == null) return null;
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buffer = new byte[16384];
                int n;
                while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
                return out.toString("UTF-8");
            }
        }

        @Override
        public void write(String name, String text) throws IOException {
            DocumentFile dir = folder(parentOf(name), true);
            if (dir == null) throw new IOException("Cannot make the folder for " + name);
            DocumentFile file = dir.findFile(leafOf(name));
            // octet-stream: the provider keeps the name as it is, with no extension added.
            if (file == null) file = dir.createFile("application/octet-stream", leafOf(name));
            if (file == null) throw new IOException("Cannot make " + name);
            try (OutputStream out = resolver.openOutputStream(file.getUri(), "wt")) {
                if (out == null) throw new IOException("Cannot write " + name);
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
        }

        @Override
        public boolean remove(String name) {
            DocumentFile dir = folder(parentOf(name), false);
            DocumentFile file = dir == null ? null : dir.findFile(leafOf(name));
            return file == null || file.delete();
        }

        @Override
        public List<String> list(String dir) {
            List<String> names = new ArrayList<>();
            DocumentFile folder = folder(dir, false);
            if (folder == null) return names;
            for (DocumentFile child : folder.listFiles()) {
                if (child.isFile() && child.getName() != null) names.add(child.getName());
            }
            return names;
        }

        @Override
        public String label() {
            String name = root.getName();
            return name == null || name.isEmpty() ? "The chosen folder" : name;
        }
    }
}
