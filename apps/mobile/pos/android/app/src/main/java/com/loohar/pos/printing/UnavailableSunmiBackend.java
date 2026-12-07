package com.loohar.pos.printing;

/** Used when no SUNMI SDK implementation has been supplied or the device has no SUNMI service. */
final class UnavailableSunmiBackend implements SunmiPrinterBackend {
    @Override
    public String status() {
        return "UNAVAILABLE";
    }

    @Override
    public void printBytes(byte[] bytes) throws Exception {
        throw new IllegalStateException("SUNMI printer service is not available on this build or device.");
    }
}
