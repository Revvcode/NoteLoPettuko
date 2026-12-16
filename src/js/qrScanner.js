/**
 * NoteLoPettuko — QR Code Generator Utility
 * Uses qrcode library to render sharp high-resolution QR codes on HTML5 canvas.
 */
import QRCode from 'qrcode';

export class QRGenerator {
  static renderQRCode(canvasElement, textUrl) {
    if (!canvasElement) return;

    QRCode.toCanvas(
      canvasElement,
      textUrl,
      {
        width: 180,
        margin: 1,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      },
      (error) => {
        if (error) console.error('[QRGenerator] Error rendering QR code:', error);
      }
    );
  }
}
