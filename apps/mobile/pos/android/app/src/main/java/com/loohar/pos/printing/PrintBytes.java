package com.loohar.pos.printing;

import com.getcapacitor.JSArray;
import org.json.JSONException;

final class PrintBytes {
    private PrintBytes() {}

    static byte[] fromJsArray(JSArray array, int maxBytes) throws JSONException {
        if (array == null || array.length() == 0) throw new IllegalArgumentException("bytes is required.");
        if (array.length() > maxBytes) throw new IllegalArgumentException("Print job is too large.");
        byte[] out = new byte[array.length()];
        for (int i = 0; i < out.length; i++) {
            int value = array.getInt(i);
            if (value < 0 || value > 255) throw new IllegalArgumentException("Byte out of range.");
            out[i] = (byte) value;
        }
        return out;
    }
}
