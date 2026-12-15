import "dotenv/config";
import app from "./app.js";
import { expireReservations } from "./models/payment.model.js";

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
  console.log(`AK Fashion Plus API running on http://localhost:${PORT}`);
});
