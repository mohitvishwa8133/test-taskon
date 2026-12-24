package com.taskon.app;

import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Process;
import android.util.Base64;

import org.json.JSONArray;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

/**
 * The app's own WebViews, reached through their DevTools socket: WebView.setWebContentsDebuggingEnabled(true) opens
 * the abstract Unix socket "webview_devtools_remote_<pid>", which only this app (the same user id) and adb can
 * connect to. It serves the DevTools HTTP list (/json) and one WebSocket per page (/devtools/page/<id>), the same
 * protocol chrome.debugger speaks in the extension.
 */
final class DevTools {
    private DevTools() {}

    private static final SecureRandom RANDOM = new SecureRandom();

    static LocalSocket open() throws IOException {
        LocalSocket socket = new LocalSocket();
        socket.connect(new LocalSocketAddress("webview_devtools_remote_" + Process.myPid(),
                LocalSocketAddress.Namespace.ABSTRACT));
        return socket;
    }

    /** The page targets, as DevTools lists them: id, type, title, url. */
    static JSONArray targets() throws Exception {
        try (LocalSocket socket = open()) {
            OutputStream out = socket.getOutputStream();
            out.write(("GET /json/list HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    .getBytes(StandardCharsets.US_ASCII));
            out.flush();
            InputStream in = socket.getInputStream();
            String head = readHead(in);
            if (!head.startsWith("HTTP/1.1 200")) throw new IOException("DevTools answered: " + firstLine(head));
            int length = -1;
            for (String line : head.split("\r\n")) {
                int colon = line.indexOf(':');
                if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase("Content-Length")) {
                    length = Integer.parseInt(line.substring(colon + 1).trim());
                }
            }
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int total = 0;
            while (length < 0 || total < length) {
                int n = in.read(buffer, 0, length < 0 ? buffer.length : Math.min(buffer.length, length - total));
                if (n < 0) break;
                body.write(buffer, 0, n);
                total += n;
            }
            return new JSONArray(body.toString("UTF-8"));
        }
    }

    private static String readHead(InputStream in) throws IOException {
        // Read byte by byte up to the blank line, so nothing after the header is taken from the stream.
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int last4 = 0;
        while (last4 != 0x0D0A0D0A) {
            int b = in.read();
            if (b < 0) throw new EOFException("DevTools closed the connection");
            head.write(b);
            last4 = (last4 << 8) | b;
            if (head.size() > 65536) throw new IOException("DevTools sent too long a header");
        }
        return head.toString("ISO-8859-1");
    }

    private static String firstLine(String head) {
        int end = head.indexOf("\r\n");
        return end < 0 ? head : head.substring(0, end);
    }

    /** What a connection reports to its owner. Called on the connection's reading thread. */
    interface Listener {
        void onMessage(String text);

        void onClosed();
    }

    /** One WebSocket to one page target. */
    static final class Connection {
        private final LocalSocket socket;
        private final InputStream in;
        private final OutputStream out;
        private final Listener listener;
        private volatile boolean closed;

        private Connection(LocalSocket socket, Listener listener) throws IOException {
            this.socket = socket;
            this.in = socket.getInputStream();
            this.out = socket.getOutputStream();
            this.listener = listener;
        }

        static Connection open(String targetId, Listener listener) throws IOException {
            LocalSocket socket = DevTools.open();
            try {
                Connection connection = new Connection(socket, listener);
                connection.handshake(targetId);
                Thread reader = new Thread(connection::readLoop, "taskon-devtools-" + targetId);
                reader.setDaemon(true);
                reader.start();
                return connection;
            } catch (IOException | RuntimeException e) {
                try {
                    socket.close();
                } catch (IOException ignored) {
                }
                throw e;
            }
        }

        private void handshake(String targetId) throws IOException {
            byte[] nonce = new byte[16];
            RANDOM.nextBytes(nonce);
            String key = Base64.encodeToString(nonce, Base64.NO_WRAP);
            // No Origin header: DevTools refuses WebSockets that come from a web page's origin.
            String request = "GET /devtools/page/" + targetId + " HTTP/1.1\r\n"
                    + "Host: localhost\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Key: " + key + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n\r\n";
            out.write(request.getBytes(StandardCharsets.US_ASCII));
            out.flush();
            String head = readHead(in);
            if (!head.startsWith("HTTP/1.1 101")) throw new IOException("DevTools refused the page: " + firstLine(head));
        }

        /** Sends one text message. */
        void send(String text) throws IOException {
            writeFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
        }

        private synchronized void writeFrame(int opcode, byte[] payload) throws IOException {
            if (closed) throw new IOException("The DevTools connection is closed");
            int length = payload.length;
            ByteArrayOutputStream frame = new ByteArrayOutputStream(length + 14);
            frame.write(0x80 | opcode);
            // A client masks every frame it sends.
            if (length < 126) {
                frame.write(0x80 | length);
            } else if (length < 65536) {
                frame.write(0x80 | 126);
                frame.write((length >>> 8) & 0xFF);
                frame.write(length & 0xFF);
            } else {
                frame.write(0x80 | 127);
                for (int shift = 56; shift >= 0; shift -= 8) frame.write((int) (((long) length >>> shift) & 0xFF));
            }
            byte[] mask = new byte[4];
            RANDOM.nextBytes(mask);
            frame.write(mask, 0, 4);
            byte[] masked = new byte[length];
            for (int i = 0; i < length; i++) masked[i] = (byte) (payload[i] ^ mask[i & 3]);
            frame.write(masked, 0, length);
            out.write(frame.toByteArray());
            out.flush();
        }

        private void readLoop() {
            ByteArrayOutputStream message = new ByteArrayOutputStream();
            try {
                while (!closed) {
                    int b0 = in.read();
                    if (b0 < 0) break;
                    int b1 = readByte();
                    boolean fin = (b0 & 0x80) != 0;
                    int opcode = b0 & 0x0F;
                    long length = b1 & 0x7F;
                    if (length == 126) {
                        length = ((long) readByte() << 8) | readByte();
                    } else if (length == 127) {
                        length = 0;
                        for (int i = 0; i < 8; i++) length = (length << 8) | readByte();
                    }
                    byte[] mask = null;
                    if ((b1 & 0x80) != 0) {
                        mask = new byte[4];
                        readFully(mask);
                    }
                    if (length > 256L * 1024 * 1024) throw new IOException("DevTools sent too large a message");
                    byte[] payload = new byte[(int) length];
                    readFully(payload);
                    if (mask != null) for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

                    if (opcode == 0x8) break;
                    if (opcode == 0x9) {
                        writeFrame(0xA, payload);
                        continue;
                    }
                    if (opcode == 0xA) continue;
                    // Text (1), binary (2) and their continuations (0) make up messages.
                    message.write(payload, 0, payload.length);
                    if (fin) {
                        String text = message.toString("UTF-8");
                        message.reset();
                        listener.onMessage(text);
                    }
                }
            } catch (IOException ignored) {
                // The page went away, or close() was called.
            }
            closeQuietly();
            listener.onClosed();
        }

        private int readByte() throws IOException {
            int b = in.read();
            if (b < 0) throw new EOFException();
            return b;
        }

        private void readFully(byte[] buffer) throws IOException {
            int offset = 0;
            while (offset < buffer.length) {
                int n = in.read(buffer, offset, buffer.length - offset);
                if (n < 0) throw new EOFException();
                offset += n;
            }
        }

        private void closeQuietly() {
            closed = true;
            try {
                socket.shutdownInput();
            } catch (IOException ignored) {
            }
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }

        boolean isClosed() {
            return closed;
        }

        /** Ends the connection; the reading thread then reports onClosed. */
        void close() {
            closeQuietly();
        }
    }
}
