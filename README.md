# Recovr

Recovr helps a business win back failed payments. For each failure it works out the likely cause, compares the possible responses by expected value, checks the choice against fixed spending and contact rules, acts, and remembers what worked.

Built for the Razorpay AI Buildathon 2026, Track 03: AI Revenue Recovery.

![Dashboard with simulated data](docs/dashboard.png)

*Every customer and amount in the screenshots is simulated.*

## The problem

Payments fail because of expired cards, low balances, gateway timeouts and abandoned checkouts. Many businesses answer all of them the same way: retry on a fixed schedule and email everyone. That wastes retries on payments that can never succeed, annoys customers, and leaves no record of why anything was done.

## How it works

Failures arrive from a Razorpay webhook, the built-in simulator or a CSV upload. All three become the same event, handled by a [LangGraph](https://langchain-ai.github.io/langgraphjs/) workflow of 12 nodes:

```mermaid
flowchart TD
    IN[Webhook, simulator or CSV] --> A[detect_event]
    A --> B[load_customer_context]
    B --> C[analyze_failure]
    C --> D[calculate_risk]
    D --> E[retrieve_memory]
    E --> F[decide_recovery_action]
    F --> G{policy_gate}
    G -- DENY --> H[policy_denied]
    G -- ALLOW --> I[execute_action]
    I --> J[observe_outcome]
    H --> K[update_memory]
    J --> K
    K --> L{evaluate_outcome}
    L -- try again --> F
    L -- done or waiting --> Z[End]
```

**Rules decide about money; the language model only advises.** Risk scores, expected value, limits and execution are ordinary tested code. The model may explain a failure and choose from a list of actions that already passed the value calculation. Its reply must match a Zod schema. If it is invalid, late or missing, the rules decide alone.

Each possible action gets a net expected value: the chance of recovery times the amount, minus the cost of the action. "Do nothing" is one of the options.

The policy gate then applies these limits ([`guardrails.js`](src/lib/engine/guardrails.js)):

| Limit | Value |
|---|---|
| Retries per case | 5, at least 30 minutes apart |
| Emails / SMS per case | 3 / 2 |
| Discount | at most 10% |
| Cost of an action | under 15% of the amount at risk |
| Contacts per customer | 5 in 30 days, across all cases |
| Human approval | needed from ₹50,000 |

When the next step depends on the customer, the workflow saves a checkpoint and pauses. A later sweep of `/api/cron` resumes it on the same thread.

## What is real and what is simulated

| Part | Status |
|---|---|
| Razorpay orders, payment links and webhooks | Real API calls, for Test Mode keys |
| "Retry" with Razorpay keys | Sends a new payment link. The case stays open until a verified payment arrives |
| "Retry" without keys | Simulated charge with a random result |
| Email and SMS | Recorded in the database but **not sent**; no provider is connected |
| Customers and results in the demo | Generated data |
| Recovery probability | Hand-written formula, not a trained model |

## Payment safety

- A payment settles a case only if it covers the full amount at risk. Smaller payments are written to the audit log and the case stays open.
- Webhooks need a valid HMAC signature. Without `RAZORPAY_WEBHOOK_SECRET`, all of them are refused.
- Checkout payments are checked against the signature and then against the order fetched from Razorpay, so a payment for one case cannot close another.
- Repeated webhooks are recognised by event ID, and closing a case runs in a transaction, so simultaneous copies count once.
- Temporary provider errors are retried with a doubling delay, then moved to a dead-letter status after four failures.

## Access control

Every page and API route needs the operator login (HTTP Basic), with two exceptions: `/api/webhooks` uses its signature, and `/api/cron` also accepts `Authorization: Bearer <CRON_SECRET>`. Requests from other websites cannot change data. In production the app answers `503` until `ADMIN_PASSWORD` is set; `next dev` stays open without it. The rules are in [`access.js`](src/lib/security/access.js).

## Run it locally

You need Node.js 22 or later. No accounts or keys are required.

```bash
git clone https://github.com/vishuweb/revenue_recovery_agent.git
cd revenue_recovery_agent
npm ci
cp .env.example .env.local
npm run dev
```

Open http://localhost:3000 and choose **Run Revenue Recovery Demo**. The SQLite database is created in `data/`.

For model explanations, run [Ollama](https://ollama.com) with `ollama pull llama3.1`, or set `LLM_PROVIDER=gemini` and `GEMINI_API_KEY`.

![One case, step by step](docs/case-timeline.png)

## Settings

| Variable | Needed for | Meaning |
|---|---|---|
| `ADMIN_USER`, `ADMIN_PASSWORD` | Production | Operator login; the user defaults to `admin` |
| `CRON_SECRET` | Scheduled sweeps | Token for `/api/cron` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Razorpay | Test Mode keys; the simulator is used without them |
| `RAZORPAY_WEBHOOK_SECRET` | Webhooks | Checks webhook signatures |
| `DATABASE_URL` | Production | PostgreSQL connection string; SQLite is used without it |
| `RECOVERY_ENGINE` | Optional | `agent` sends webhook failures through LangGraph; otherwise a simpler rule-based pipeline is used |
| `LLM_PROVIDER`, `GEMINI_*`, `OLLAMA_*` | Optional | Which model gives the explanations |
| `AGENT_RECHECK_DELAY_MS` | Optional | Wait before a paused case is checked again (default 30 minutes) |
| `ALLOW_DESTRUCTIVE_RESET` | Optional | Must be `true` before the demo may reset a PostgreSQL database |

[`.env.example`](.env.example) explains each one. To deploy, set the production values, point Razorpay's webhook at `https://<your-domain>/api/webhooks`, and have a scheduler call `/api/cron`.

## Database

SQLite and PostgreSQL share one adapter interface. Amounts are stored as whole paise.

```mermaid
erDiagram
    customers ||--o{ subscriptions : has
    customers ||--o{ invoices : receives
    customers ||--o{ payments : makes
    subscriptions |o--o{ invoices : bills
    invoices |o--o{ payments : "paid by"
    payments ||--o{ recovery_cases : opens
    customers ||--o{ recovery_cases : has
    recovery_cases ||--o{ recovery_actions : contains
    customers |o--o{ events : triggers
    payments |o--o{ events : triggers
```

`audit_log` records decisions and payments, and `dataset_runs` stores CSV results. The agent keeps its long-term memory (`agent_memory`) and LangGraph checkpoints in separate SQLite files, or in the same PostgreSQL database.

## API

| Route | Method | Purpose |
|---|---|---|
| `/api/webhooks` | POST | Signed Razorpay events |
| `/api/webhooks/simulate` | POST | The same events, unsigned, for the simulator (login needed) |
| `/api/razorpay/order`, `/verify` | POST | Create and confirm a checkout payment |
| `/api/cases` | GET, POST | List or open cases |
| `/api/cases/[id]` | GET, PATCH | Case detail and operator decisions |
| `/api/cases/[id]/actions` | POST | Run an action |
| `/api/agent/run`, `/batch`, `/resume` | POST | Run the agent on one payment, a batch, or paused cases |
| `/api/agent/cases/[id]`, `/metrics`, `/strategies` | GET | Agent timeline and results |
| `/api/dataset/parse`, `/run` | POST | Check and process a CSV (up to 5,000 rows) |
| `/api/dataset/runs`, `/runs/[id]`, `/sample` | GET | Past CSV runs and sample files |
| `/api/dashboard`, `/api/audit`, `/api/customers`, `/api/customers/[id]` | GET | Data for the pages |
| `/api/events`, `/api/simulator` | POST | Business events and test scenarios |
| `/api/cron` | GET | Run due retries and resume paused cases |

## Tests

```bash
npm test        # 72 tests, then an end-to-end script
npm run build
```

The tests use a temporary SQLite database and the simulator, whatever is in `.env.local`. They cover the value calculation, limits, agent pauses and memory, forged and partial payments, duplicate webhooks, retry backoff and access rules. CI is set up to run them and the build on Ubuntu and Windows.

`npm run test:ollama` is a separate check that needs Ollama running.

## Limitations

- Email and SMS are not connected to a provider.
- No scheduler is included, so paused cases wait until something calls `/api/cron`.
- There is one operator login, with no separate users or roles, and no limit on login attempts.
- "Assisted" recoveries only mean that an action came before the payment. Proving cause would need a control group.
- The comparison with a simple retry schedule is an estimate, not a measurement.
- Batch runs skip the language model to stay fast.
- The PostgreSQL path is not covered by the automated tests.
- `npm audit` reports a memory-exhaustion advisory for Zod 3, which needs a major upgrade. Zod is used here on model replies, not on requests.

## AI assistance

The December 2026 payment, access-control and reporting fixes, their tests and this README were written with an AI coding assistant.

## License

[MIT](LICENSE)
