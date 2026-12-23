import "dotenv/config";
import app from "./app.js";
import { expireReservations } from "./models/payment.model.js";
import { processDueInvoices } from "./services/moloniInvoices.service.js";
import { processDueProduct } from "./services/moloniProductSync.service.js";

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  async function reconcile() {
    try {
      await expireReservations();
    } catch (error) {
      console.error("Stock reservation check failed", error.code);
    } finally {
      setTimeout(reconcile, 60000).unref();
    }
  }
  void reconcile();
  async function invoiceOrders() {
    try {
      await processDueInvoices();
    } catch (error) {
      console.error("Invoice queue unavailable", error.code);
    } finally {
      setTimeout(invoiceOrders, 15000).unref();
    }
  }
  void invoiceOrders();
  async function syncProducts() {
    try {
      await processDueProduct();
    } catch (error) {
      console.error("Product sync queue unavailable", error.code);
    } finally {
      setTimeout(syncProducts, 15000).unref();
    }
  }
  void syncProducts();
  console.log(`AK Fashion Plus API running on http://localhost:${PORT}`);
});
