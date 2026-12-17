import { query } from "../config/database.js";
import { fail, ok } from "../utils/apiResponse.js";

function portugueseNif(value) {
  if (!/^[1-9]\d{8}$/.test(value) || /^(\d)\1{8}$/.test(value)) return false;
  const sum = [...value.slice(0, 8)].reduce(
    (acc, n, i) => acc + Number(n) * (9 - i),
    0,
  );
  const digit = 11 - (sum % 11);
  return Number(value[8]) === (digit >= 10 ? 0 : digit);
}

export async function billing(req, res) {
  res.set("Cache-Control", "private, no-store");
  const user = req.user.id;
  if (req.method === "GET") {
    const [row] = await query(
      "SELECT name,country,vat,address,city,zip_code FROM customer_billing WHERE user_id = :user",
      { user },
    );
    return ok(res, row ?? null);
  }
  if (req.method === "DELETE") {
    await query("DELETE FROM customer_billing WHERE user_id = :user", { user });
    return ok(res);
  }
  const input = req.body;
  const lengths = {
    name: 150,
    address: 180,
    city: 80,
    zip_code: 20,
    country: 2,
    vat: 30,
  };
  if (!input || Object.keys(input).some((k) => !Object.hasOwn(lengths, k)))
    return fail(res, 422, "billing.invalid");
  const data = {};
  for (const [field, max] of Object.entries(lengths)) {
    const value = input[field] ?? "";
    if (
      typeof value !== "string" ||
      value.length > max ||
      /[\x00-\x1f]/.test(value)
    )
      return fail(res, 422, "billing.invalid");
    data[field] = value.trim();
  }
  data.country = data.country.toUpperCase();
  data.vat = data.vat.toUpperCase().replace(/\s/g, "") || null;
  if (
    !data.name ||
    !data.address ||
    !data.city ||
    !/^[A-Z]{2}$/.test(data.country)
  )
    return fail(res, 422, "billing.invalid");
  if (data.country === "PT") {
    data.vat = data.vat?.replace(/^PT/, "") || null;
    if (input.vat?.trim() && (!data.vat || !portugueseNif(data.vat)))
      return fail(res, 422, "billing.nifError");
    if (!/^\d{4}-\d{3}$/.test(data.zip_code))
      return fail(res, 422, "billing.zipError");
  } else if (data.vat && !/^[A-Z0-9.-]{2,30}$/.test(data.vat)) {
    return fail(res, 422, "billing.invalid");
  }
  await query(
    `INSERT INTO customer_billing (user_id,name,country,vat,address,city,zip_code)
     VALUES (:user,:name,:country,:vat,:address,:city,:zip_code)
     ON DUPLICATE KEY UPDATE name=:name,country=:country,vat=:vat,address=:address,city=:city,zip_code=:zip_code`,
    { ...data, user },
  );
  return ok(res, data);
}
