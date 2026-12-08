package com.loohar.pos.printing;

/**
 * Seam between the Capacitor plugin and the SUNMI print service.
 *
 * Loohar does not bundle any SUNMI SDK binary or AIDL file. The owner supplies the official SDK
 * after confirming its licence permits redistribution (see docs/operations/SUNMI_PRINTER_INTEGRATION.md),
 * then adds SunmiPrinterBackendImpl in this package implementing this interface. Until then the
 * plugin reports the printer as unavailable and never prints.
 */
public interface SunmiPrinterBackend {
    /** One of READY, OUT_OF_PAPER, COVER_OPEN, OFFLINE, ERROR, UNAVAILABLE. */
    String status();

    /** Sends raw ESC/POS bytes. Throws if the service rejected the call. */
    void printBytes(byte[] bytes) throws Exception;
}
