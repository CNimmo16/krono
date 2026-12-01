import { createAuthClient } from "better-auth/react";
import { inferAdditionalFields } from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";

export const authClient = createAuthClient({
  basePath: "/api/auth",
  plugins: [
    passkeyClient(),
    // Mirrors user.additionalFields in src/worker/auth.ts so session.user.currency is typed.
    inferAdditionalFields({ user: { currency: { type: "string", required: false } } }),
  ],
});
