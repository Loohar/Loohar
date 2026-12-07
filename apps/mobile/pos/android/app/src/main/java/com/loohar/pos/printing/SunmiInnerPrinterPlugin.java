package com.loohar.pos.printing;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONException;

/**
 * SUNMI built-in printer. Not verified on any device.
 * The real backend (SunmiPrinterBackendImpl) is supplied by the owner; see SunmiPrinterBackend.
 */
@CapacitorPlugin(name = "LooharSunmiPrinter")
public class SunmiInnerPrinterPlugin extends Plugin {
    static final int MAX_BYTES = 256 * 1024;
    private SunmiPrinterBackend backend;

    private synchronized SunmiPrinterBackend backend() {
        if (backend == null) {
            try {
                Class<?> impl = Class.forName("com.loohar.pos.printing.SunmiPrinterBackendImpl");
                backend = (SunmiPrinterBackend) impl.getConstructor(android.content.Context.class).newInstance(getContext());
            } catch (Throwable missing) {
                backend = new UnavailableSunmiBackend();
            }
        }
        return backend;
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();
        try {
            result.put("status", backend().status());
        } catch (Throwable error) {
            result.put("status", "ERROR");
        }
        call.resolve(result);
    }

    @PluginMethod
    public void printBytes(PluginCall call) {
        final byte[] bytes;
        try {
            bytes = PrintBytes.fromJsArray(call.getArray("bytes"), MAX_BYTES);
        } catch (IllegalArgumentException | JSONException error) {
            call.reject(error.getMessage(), "INVALID_BYTES");
            return;
        }
        new Thread(() -> {
            try {
                backend().printBytes(bytes);
                call.resolve(new JSObject().put("ok", true));
            } catch (Throwable error) {
                // The service may have moved paper before failing: report as an uncertain outcome.
                call.reject(String.valueOf(error.getMessage()), "PRINT_OUTCOME_UNKNOWN");
            }
        }, "loohar-sunmi-print").start();
    }
}
