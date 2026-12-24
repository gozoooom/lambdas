import assert from "node:assert/strict";
import { splitUsername } from "./username.mjs";
assert.deepEqual(splitUsername("google_1234"), { providerName: "google", providerUserId: "1234" });
assert.deepEqual(splitUsername("microsoft_AAAA_bbb-CC"), { providerName: "microsoft", providerUserId: "AAAA_bbb-CC" });
assert.deepEqual(splitUsername("signinwithapple_001234.abcd_ef.0123"), { providerName: "signinwithapple", providerUserId: "001234.abcd_ef.0123" });
assert.deepEqual(splitUsername("plainuser"), { providerName: "plainuser", providerUserId: "" });
console.log("ok 4/4");
