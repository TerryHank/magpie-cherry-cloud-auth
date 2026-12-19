# 0.1.1

- Read `/api/v1/account` to list every model the account is entitled to, so paid models (Cherry Plus) appear next to the free standalone model instead of being filtered out.
- Exclude paid models the account has no active entitlement for, and AMD models that still need activation.
- Show the account's real quota pools on the usage card: used share, remaining percentage, reset time and covered models, with the plan name and expiry.
- Tag paid models with their plan name; keep the `免费` and `AMD · 免费` tags for free models.
- Map `anthropic-messages` catalog entries to `@ai-sdk/anthropic`.

# 0.1.0

- Add native browser sign-in through Cherry's published account SDK.
- Generate a separate device key and session for each sign-in.
- Sign cloud requests and renew rotating tokens under Magpie's account lock.
- Let Magpie route, translate and stream model requests directly to Cherry Cloud.
- Fetch free model metadata dynamically, with AMD tags and native usage-card actions.
- Observe token usage without saving conversation text.
- Include no personal session, credential, custom page, tray process or local model relay.
