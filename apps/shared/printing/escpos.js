// Pure ESC/POS encoding for plain-text tickets. Returns an array of byte values (0-255) so it can
// cross the Capacitor bridge as JSON. Text is limited to what ESC/POS code page 437/858 style
// printers can show; characters outside Latin-1 become "?".
const ESC = 0x1b, GS = 0x1d, LF = 0x0a;

export function escposFromText(text, { cut = true, feedLines = 3, codePage = 0 } = {}) {
  const bytes = [ESC, 0x40, ESC, 0x74, codePage & 0xff]; // initialize, select code page
  for (const ch of String(text ?? "").replace(/\r\n?/g, "\n")) {
    const code = ch.codePointAt(0);
    if (ch === "\n") bytes.push(LF);
    else if (code >= 0x20 && code <= 0x7e) bytes.push(code);
    else bytes.push(0x3f);
  }
  bytes.push(LF);
  for (let i = 0; i < feedLines; i += 1) bytes.push(LF);
  if (cut) bytes.push(GS, 0x56, 0x42, 0x00); // partial cut with feed
  return bytes;
}

// Drawer kick pulse (pin 2). Only sent if a drawer is configured; never used by default.
export const ESCPOS_DRAWER_KICK = Object.freeze([ESC, 0x70, 0x00, 0x19, 0xfa]);
