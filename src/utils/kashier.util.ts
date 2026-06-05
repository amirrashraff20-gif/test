import crypto from 'crypto';

export class KashierUtil {
  /**
   * Generates HMAC SHA256 signature required by Kashier API.
   * Note: The exact string-to-hash format depends on the specific Kashier endpoint.
   * This is a generic implementation for creating HMAC signatures.
   * 
   * @param payloadString The concatenated string of parameters as specified in Kashier Docs.
   * @param secretKey The Kashier API Key.
   * @returns The generated signature.
   */
  static generateSignature(payloadString: string, secretKey: string): string {
    const hmac = crypto.createHmac('sha256', secretKey);
    hmac.update(payloadString);
    return hmac.digest('hex');
  }

  static generateOrderHash(orderId: string, amount: number, currency: string, merchantId: string, secretKey: string): string {
    // Kashier uses a dot-separated concatenation for Hosted Payment Page signatures.
    // Format: `/?payment=${merchantId}.${orderId}.${amount}.${currency}`
    const path = `/?payment=${merchantId}.${orderId}.${amount}.${currency}`;
    return this.generateSignature(path, secretKey);
  }
}
