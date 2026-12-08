package com.loohar.pos.printing;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Raw ESC/POS over TCP (default port 9100) for Ethernet printers. Not verified on any printer.
 * No credentials are accepted or stored. Only private-network IPv4 literals are allowed so web
 * content cannot use the plugin to reach arbitrary hosts.
 *
 * Errors carry data.phase: "connect" means no byte was sent (safe to retry); "write" means bytes
 * may have reached the printer (the job outcome is uncertain and must not be retried blindly).
 */
@CapacitorPlugin(name = "LooharEscposTcp")
public class EscposTcpPlugin extends Plugin {
    static final int MAX_BYTES = 256 * 1024;
    private final ExecutorService workers = Executors.newCachedThreadPool();

    static boolean isAllowedHost(String host) {
        if (host == null) return false;
        String[] parts = host.split("\\.");
        if (parts.length != 4) return false;
        int[] o = new int[4];
        for (int i = 0; i < 4; i++) {
            if (!parts[i].matches("\\d{1,3}")) return false;
            o[i] = Integer.parseInt(parts[i]);
            if (o[i] > 255) return false;
        }
        return o[0] == 10
            || (o[0] == 172 && o[1] >= 16 && o[1] <= 31)
            || (o[0] == 192 && o[1] == 168)
            || (o[0] == 169 && o[1] == 254)
            || o[0] == 127;
    }

    static int clampTimeout(Integer value, int fallback, int max) {
        if (value == null || value <= 0) return fallback;
        return Math.min(value, max);
    }

    private void fail(PluginCall call, String message, String code, String phase) {
        JSObject data = new JSObject();
        data.put("phase", phase);
        call.reject(message, code, data);
    }

    @PluginMethod
    public void probe(PluginCall call) {
        final String host = call.getString("host");
        final int port = call.getInt("port", 9100);
        final int connectTimeout = clampTimeout(call.getInt("connectTimeoutMs"), 2000, 10000);
        if (!isAllowedHost(host) || port < 1 || port > 65535) {
            fail(call, "Printer address must be a private IPv4 address and a valid port.", "INVALID_TARGET", "connect");
            return;
        }
        workers.submit(() -> {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(host, port), connectTimeout);
                call.resolve(new JSObject().put("reachable", true));
            } catch (Exception error) {
                call.resolve(new JSObject().put("reachable", false));
            }
        });
    }

    @PluginMethod
    public void send(PluginCall call) {
        final String host = call.getString("host");
        final int port = call.getInt("port", 9100);
        final int connectTimeout = clampTimeout(call.getInt("connectTimeoutMs"), 3000, 10000);
        final int writeTimeout = clampTimeout(call.getInt("writeTimeoutMs"), 5000, 30000);
        final byte[] bytes;
        try {
            bytes = PrintBytes.fromJsArray(call.getArray("bytes"), MAX_BYTES);
        } catch (Exception error) {
            fail(call, String.valueOf(error.getMessage()), "INVALID_BYTES", "connect");
            return;
        }
        if (!isAllowedHost(host) || port < 1 || port > 65535) {
            fail(call, "Printer address must be a private IPv4 address and a valid port.", "INVALID_TARGET", "connect");
            return;
        }
        workers.submit(() -> {
            Socket socket = new Socket();
            try {
                try {
                    socket.connect(new InetSocketAddress(host, port), connectTimeout);
                } catch (Exception error) {
                    fail(call, "Could not reach the printer.", "CONNECT_FAILED", "connect");
                    return;
                }
                Future<?> write = workers.submit(() -> {
                    OutputStream out = socket.getOutputStream();
                    out.write(bytes);
                    out.flush();
                    return null;
                });
                try {
                    write.get(writeTimeout, TimeUnit.MILLISECONDS);
                    call.resolve(new JSObject().put("ok", true));
                } catch (TimeoutException timeout) {
                    write.cancel(true);
                    fail(call, "Printer did not accept the data in time. It may have printed.", "WRITE_TIMEOUT", "write");
                } catch (Exception error) {
                    fail(call, "Sending to the printer failed part way. It may have printed.", "WRITE_FAILED", "write");
                }
            } finally {
                try { socket.close(); } catch (Exception ignored) {}
            }
        });
    }
}
