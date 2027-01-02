/** Loads Razorpay Checkout (checkout.js) once. */
let razorpayScript: Promise<boolean> | null = null;
export function loadRazorpay(): Promise<boolean> {
  if ((window as any).Razorpay) return Promise.resolve(true);
  if (!razorpayScript) {
    razorpayScript = new Promise((resolve) => {
      const el = document.createElement('script');
      el.src = 'https://checkout.razorpay.com/v1/checkout.js';
      el.async = true;
      el.onload = () => resolve(!!(window as any).Razorpay);
      el.onerror = () => { razorpayScript = null; resolve(false); };
      document.body.appendChild(el);
    });
  }
  return razorpayScript;
}
