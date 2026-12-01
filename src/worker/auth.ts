import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { passkey } from "@better-auth/passkey";
import { z } from "zod";
import { CURRENCIES, DEFAULT_CURRENCY } from "../shared/currencies";

export type AuthEnv = {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  /** Public origin, e.g. https://krono.example.workers.dev. Defaults to the request's origin. */
  BETTER_AUTH_URL?: string;
};

const Email = z.email().max(254);

/**
 * Options shared by the runtime auth instance and the schema generator.
 * Sign-up is passkey-first: the client sends the email as the registration `context`,
 * we create the user once the authenticator response verifies, and Better Auth starts a session.
 */
export function authOptions(baseURL: string): BetterAuthOptions {
  const { hostname, origin } = new URL(baseURL);
  return {
    appName: "Krono",
    baseURL,
    basePath: "/api/auth",
    trustedOrigins: [origin],
    user: {
      additionalFields: {
        // Billing currency, set from the picker via POST /api/auth/update-user.
        currency: {
          type: "string",
          required: false,
          defaultValue: DEFAULT_CURRENCY,
          validator: { input: z.enum(CURRENCIES) },
        },
      },
    },
    advanced: {
      // The schema is owned by our D1 migrations. Left on, Better Auth introspects every table on each new
      // auth instance (3 D1 round trips) and we build one per request.
      database: { validateSchema: false },
    },
    session: {
      // Validate sessions from a signed cookie for up to 5 minutes instead of a D1 lookup on every request.
      // Sign-out still clears it immediately; a session revoked elsewhere lingers for at most this long.
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    plugins: [
      passkey({
        rpName: "Krono",
        rpID: hostname,
        origin,
        authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
        registration: {
          requireSession: false,
          resolveUser: async ({ ctx, context }) => {
            const session = ctx.context.session;
            if (session) return { id: session.user.id, name: session.user.email };
            const email = Email.safeParse(context?.trim().toLowerCase());
            if (!email.success) throw new APIError("BAD_REQUEST", { message: "Enter a valid email" });
            if (await ctx.context.internalAdapter.findUserByEmail(email.data)) {
              throw new APIError("BAD_REQUEST", {
                message: "An account with that email already exists. Sign in instead.",
              });
            }
            return { id: crypto.randomUUID(), name: email.data };
          },
          afterVerification: async ({ ctx, user }) => {
            if (ctx.context.session) return;
            // Passkey-first sign-up: the user doesn't exist yet, so create it now.
            const email = user.name;
            if (await ctx.context.internalAdapter.findUserByEmail(email)) {
              throw new APIError("BAD_REQUEST", { message: "An account with that email already exists." });
            }
            const created = await ctx.context.internalAdapter.createUser(
              { email, name: email.split("@")[0], emailVerified: false },
              { method: "passkey" },
            );
            return { userId: created.id };
          },
        },
      }),
    ],
  };
}

export function createAuth(env: AuthEnv, requestUrl: string) {
  const baseURL = env.BETTER_AUTH_URL ?? new URL(requestUrl).origin;
  return betterAuth({
    ...authOptions(baseURL),
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
  });
}

export type Auth = ReturnType<typeof createAuth>;
export type SessionUser = NonNullable<Awaited<ReturnType<Auth["api"]["getSession"]>>>["user"];
