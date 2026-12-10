import assert from "node:assert/strict";
import test from "node:test";
import Otp from "../models/Otp.js";

const indexes = Otp.schema.indexes();

test("OTP expiry is declared once, as an automatic cleanup index", () => {
  const expiryIndexes = indexes.filter(([key]) =>
    Object.keys(key).length === 1 && key.expiresAt === 1
  );
  assert.equal(expiryIndexes.length, 1);
  assert.equal(expiryIndexes[0][1].expireAfterSeconds, 0);
  assert.equal(Otp.schema.path("expiresAt").instance, "Date");
  assert.equal(Otp.schema.path("expiresAt").isRequired, true);
});

test("OTP records remain unique per email and purpose", () => {
  const uniqueIndex = indexes.find(([key]) =>
    Object.keys(key).join(",") === "email,purpose" &&
    key.email === 1 && key.purpose === 1
  );
  assert.equal(uniqueIndex?.[1].unique, true);
});
