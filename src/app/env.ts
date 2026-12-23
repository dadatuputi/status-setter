export interface Env {
  STATE: KVNamespace;
  /** Slack app credentials */
  SLACK_SIGNING_SECRET: string;
  SLACK_CLIENT_ID: string;
  SLACK_CLIENT_SECRET: string;
  /** 32 random bytes, base64: encrypts tokens, calendar links and webhook secrets */
  ENCRYPTION_KEY: string;
  /** optional: a bot token set by hand instead of by the install link */
  SLACK_BOT_TOKEN?: string;
  /** tests only: another Slack API base */
  SLACK_API_BASE?: string;
  /** a binding to this same Worker, so the cron runs each person in their own invocation */
  SELF?: Fetcher;
  /** optional Rate Limiting binding for webhook calls */
  HOOK_LIMIT?: RateLimit;
  /** optional: who gets limit alerts; default is whoever installed the app */
  ADMIN_SLACK_ID?: string;
  /** optional: a token with Account Analytics Read, and the account id, for early usage warnings */
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
}
