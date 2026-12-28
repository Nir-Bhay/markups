/**
 * Pure QR length limits shared by the share UI and the QR generator.
 * Kept separate from `./qr.js` so the share UI can validate links without
 * loading the vendored QR encoder at startup.
 * @module services/share/qrLimits
 */

// Byte-mode QR v40-L holds 2953 bytes; stay well under for reliable scanning.
export const QR_MAX_CHARS = 2000;

export function qrFits(text) {
    return String(text ?? '').length > 0 && String(text ?? '').length <= QR_MAX_CHARS;
}
