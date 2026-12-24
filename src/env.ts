import type { ProjectCoordinator } from "./coordinator";
import type { CheckRunner } from "./checks";
import type { MergeFlowParams } from "./coordinator/mergeflow";
import type { GitService } from "./gitservice";

export interface Env {
  /** Runs each merge of the queue as a Workflow (src/mergeflow.ts). Without it the alarm merges inline. */
  MERGE_FLOW?: Workflow<MergeFlowParams>;
  ARTIFACTS?: Artifacts;
  ARTIFACTS_SHIM_URL?: string;
  LOOM_ADMIN_TOKEN?: string;
  /** Seals the keys people save in a project's Settings. Falls back to LOOM_ADMIN_TOKEN. */
  LOOM_SECRET_KEY?: string;
  /** A server-wide Claude key for the deputy, used when a project has none of its own. */
  ANTHROPIC_API_KEY?: string;
  /** GitHub OAuth app for people signing in. */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** The GitHub app's name in its URL, for its install link, when the app came from secrets rather than /auth/setup. */
  GITHUB_APP_SLUG?: string;
  /** GitHub logins (comma-separated) who own every project. */
  LOOM_OWNERS?: string;
  /** Comma-separated public projects to show first-time visitors, the first one opening by default. */
  LOOM_SHOWCASE?: string;
  /** The change the landing page links to, as "<project>/<change id>". */
  LOOM_FEATURED?: string;
  /** Google Analytics 4 measurement ID ("G-XXXXXXX") or Tag Manager container ("GTM-XXXXXXX") for the hosted site. Unset sends nothing to Google. */
  LOOM_GA_ID?: string;
  /** GitHub logins allowed to create projects; unset or "*" lets anyone signed in. */
  LOOM_CREATORS?: string;
  /** Projects one person (not an owner of the server) may create. Default 5; 0 means no limit. */
  LOOM_PROJECTS_PER_PERSON?: string;
  /** Agents one project may hold. Default 300; 0 means no limit. */
  LOOM_MAX_AGENTS?: string;
  /** Minutes of checks one project may run a day (UTC). Default 120; 0 means no limit. Past it, the merge queue waits for the next day. */
  LOOM_CHECK_MINUTES_PER_DAY?: string;
  /** Bytes of session traces a project may hold when the server takes no payments (default 2 GB; 0 is no limit). */
  LOOM_TRACE_BYTES?: string;
  /** Days a session trace is kept when the server takes no payments (default 90; 0 is forever). */
  LOOM_TRACE_DAYS?: string;
  /** Stripe: with both set, people get the free plan and can pay for Mergery Pro (src/billing.ts). */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** A Stripe price for Mergery Pro; without one, Checkout uses $10 a month. */
  STRIPE_PRICE_ID?: string;
  /** A Stripe price for Mergery Swarm. Without one (and a live key), Swarm shows on /pricing but can't be bought yet. */
  STRIPE_SWARM_PRICE_ID?: string;
  /** A customer portal configuration for Mergery, when the account's default isn't the one to show. */
  STRIPE_PORTAL_CONFIGURATION?: string;
  /** Tests point this at a stand-in. Defaults to https://api.stripe.com. */
  STRIPE_API_URL?: string;
  /** "1" in local development: /auth/dev?login=x signs in without GitHub. */
  LOOM_DEV_LOGIN?: string;
  /** Where preview links point, e.g. a separate domain routed to this Worker; defaults to Mergery's own origin. */
  LOOM_PREVIEW_ORIGIN?: string;
  /** A Trust server (github.com/GeraniumLabs/Trust) projects can use with one click; each gets its own space there. Projects can also connect their own space without it. */
  TRUST_URL?: string;
  /** Optional service binding to that Trust Worker, when it runs on the same Cloudflare account. */
  TRUST?: Fetcher;
  /** Workers AI, for Clef: the deputy's judge when no TypeSafe or Anthropic key is set. Absent in local development. */
  AI?: Ai;
  /** The AI Gateway that Mergery's review agent calls models through. Default "default". */
  LOOM_AI_GATEWAY?: string;
  /** Local development and tests: an Anthropic-compatible stand-in for the review agent (the shim serves one). */
  LOOM_REVIEW_MODEL_URL?: string;
  /** Ask Mergery (src/helpdesk.ts): the model it runs through the AI binding when the server has no Anthropic key: a Workers AI model (@cf/…) or an AI Gateway catalog model on Unified Billing (anthropic/claude-haiku-5.5). Default Llama 4 Scout, which is also the fallback. */
  LOOM_ASK_MODEL?: string;
  /** An Anthropic key for Ask Mergery alone (Claude Haiku), so it can use Claude without switching the review agent and deputy to the server's key. */
  LOOM_ASK_ANTHROPIC_KEY?: string;
  /** Ask Mergery's allowance: questions per person a day (default 40) and a minute (6), and for the whole server a day (2000). 0 is no limit. */
  LOOM_ASK_PER_DAY?: string;
  LOOM_ASK_PER_MINUTE?: string;
  LOOM_ASK_SERVER_PER_DAY?: string;
  /**
   * Side effects (email, webhooks, Trust writes, mirror pushes, AI reviews) go out through this Queue
   * (src/effects.ts) so slow outside calls don't hold a project's object. Without it the object makes them itself.
   */
  EFFECTS?: Queue<unknown>;
  /** Cloudflare Email Service: emails people when something needs them. Needs LOOM_EMAIL_FROM on a domain onboarded to Email Service. */
  EMAIL?: SendEmail;
  /** The address Mergery sends from, e.g. loom@example.com. */
  LOOM_EMAIL_FROM?: string;
  TYPESAFE_API_KEY?: string;
  /** Where issues are imported from; tests point it at a stand-in. Defaults to https://api.github.com. */
  GITHUB_API_URL?: string;
  TYPESAFE_URL?: string;
  PROJECT: DurableObjectNamespace<ProjectCoordinator>;
  /** Containers that run each project's checks. Absent in local development, where the shim runs them. */
  CHECKS?: DurableObjectNamespace<CheckRunner>;
  /** The git service: a container per project running native git (src/gitservice.ts). Absent locally unless GIT_SERVICE_URL points at one. */
  GIT?: DurableObjectNamespace<GitService>;
  /** A git service started by hand (local development, tests): git-service/server.ts's address. */
  GIT_SERVICE_URL?: string;
  CONTEXT: R2Bucket;
  /** EU residency: an Artifacts namespace created with jurisdiction "eu", and an R2 bucket created in the EU. Both or neither. */
  ARTIFACTS_EU?: Artifacts;
  CONTEXT_EU?: R2Bucket;
  /** Artifacts namespace names, as in wrangler.toml; push subscriptions name them. Default "loom" and "loom-eu". */
  ARTIFACTS_NAMESPACE?: string;
  ARTIFACTS_EU_NAMESPACE?: string;
  /** US FedRAMP residency, the same way: an Artifacts namespace and an R2 bucket with jurisdiction "fedramp". Both or neither. */
  ARTIFACTS_FEDRAMP?: Artifacts;
  CONTEXT_FEDRAMP?: R2Bucket;
  ARTIFACTS_FEDRAMP_NAMESPACE?: string;
  /** Artifacts push events: the queue they arrive on, and an API token (Queues Write) to subscribe each workspace. */
  CF_ACCOUNT_ID?: string;
  CF_EVENTS_TOKEN?: string;
  ARTIFACTS_EVENTS_QUEUE_ID?: string;
  ASSETS: Fetcher;
  /** This deploy's version: the app's scripts are served under /v/<id>/ and cached for a year (src/assets.ts). */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}
