# 🤖 LinkedIn AI Agent

> An autonomous AI Agent that researches trending tech topics and publishes tailored LinkedIn posts — fully hands-free, using **free AI models**.

[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![OpenRouter](https://img.shields.io/badge/OpenRouter-Free%20AI%20Models-7C3AED)](https://openrouter.ai/)
[![LinkedIn API](https://img.shields.io/badge/LinkedIn-UGC%20Posts%20API%20v2-0A66C2?logo=linkedin)](https://developer.linkedin.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## 🎯 What This Project Does

This project is a **production-grade Agentic AI system** that runs autonomously on a schedule — no human intervention required. It:

1. **Researches** real-time trending topics from **4 sources in parallel**: NewsAPI, Hacker News, DEV.to, and GitHub Trending
2. **Reasons & writes** via an agentic tool-calling loop powered by **OpenRouter** (free LLaMA 3.1, Mistral, or Gemma models)
3. **Validates** post content for PII, character limits, and uses a dry-run check before publishing
4. **Publishes** directly to LinkedIn via **OAuth 2.0** and the **UGC Posts API**
5. **Enforces** safety guardrails: daily post caps, encrypted token storage, rate limiting

> 💡 **100% free to run** — OpenRouter's free tier (no credit card needed) powers the AI reasoning.

---

## ✨ Key Features & Skills Demonstrated

| Skill Area | Implementation |
|---|---|
| **Agentic AI Design** | Multi-step autonomous loop with OpenRouter tool-calling (ReAct pattern); 10-iteration cap; deduplication of tool calls |
| **Multi-API Integration** | LinkedIn UGC API, OpenRouter (OpenAI-format), NewsAPI, Hacker News (Algolia), DEV.to, GitHub Search API |
| **Security Engineering** | AES-256-GCM token encryption, Zod env schema validation, Winston secret redaction |
| **Resilience Patterns** | `Promise.allSettled()` for parallel data fetching, `p-retry` with exponential backoff, per-service rate limiting |
| **Node.js Best Practices** | ES Modules, async/await, `p-queue` concurrency control, graceful SIGTERM/SIGINT shutdown |
| **Content Safety** | PII detection (email/SSN patterns) before publishing, dry-run validation step, daily post limit (max 5/day) |
| **Testing** | Jest unit + integration test suites |

---

## 🏗️ Architecture

```
┌───────────────────────────────────────────────────────────┐
│                   Cron Scheduler (node-cron)               │
│              Default: daily at 9 AM                        │
└──────────────────────────┬────────────────────────────────┘
                           │ triggers
                           ▼
┌──────────────────────────────────────────────────────────────┐
│                   Orchestrator Agent                          │
│  • Pre-flight checks (daily limit, LinkedIn token validity)   │
│  • Concurrency guard (p-queue, concurrency: 1)                │
│  • TOOL_REGISTRY dispatch → Claude→tool→Claude loop           │
└──────┬───────────────────────┬──────────────────────────────┘
       │                       │
       ▼                       ▼
┌──────────────┐   ┌───────────────────────────────────────┐
│ Trend Search │   │         Claude Service                  │
│    Tool      │   │    (OpenRouter Agentic Loop)            │
│              │   │                                         │
│ • NewsAPI    │   │  1. Send message + tool definitions     │
│ • Hacker News│   │  2. Model returns tool_calls            │
│ • DEV.to     │   │  3. Execute via TOOL_REGISTRY           │
│ • GitHub     │   │  4. Send tool results back              │
│              │   │  5. Repeat until end_turn               │
│ (parallel    │   │  max 10 iterations                      │
│  allSettled) │   └──────────────────┬──────────────────────┘
└──────────────┘                      │
                                      ▼
                          ┌───────────────────────┐
                          │   LinkedIn Post Tool   │
                          │                        │
                          │  • Validate (PII/len)  │
                          │  • Dry-run check first  │
                          │  • OAuth 2.0 Bearer     │
                          │  • UGC Posts API v2     │
                          └───────────────────────┘
                                      │
            ┌─────────────────────────┴──────────────────────┐
            │  Rate Limiter  │  PostTracker  │  AES-256-GCM   │
            │  (per-service) │  (daily cap)  │  Encryption    │
            └────────────────────────────────────────────────┘
```

### How the Agentic Loop Works

```
Orchestrator sends prompt → OpenRouter model evaluates
        ↓
Model returns tool_calls → Execute tool(s) via TOOL_REGISTRY
        ↓
Feed tool_result back → Model evaluates again
        ↓
Repeat until finish_reason = stop (or 10-iteration cap hit)
        ↓
LinkedIn post validated (dry-run) → published live ✅
```

The model **autonomously decides** which tools to call and in what order. The orchestrator handles the loop, deduplication, error recovery, and safety limits.

---

## 🛠️ Tech Stack

- **Runtime**: Node.js 22 LTS (ES Modules)
- **AI**: [OpenRouter](https://openrouter.ai/) — free LLaMA 3.1 / Mistral / Gemma models via OpenAI SDK
- **APIs**: LinkedIn UGC Posts API v2, NewsAPI, Hacker News (Algolia), DEV.to, GitHub Search API
- **Auth**: OAuth 2.0 (LinkedIn), API keys (NewsAPI), public REST (HN, DEV.to, GitHub)
- **Security**: AES-256-GCM encryption (`crypto`), Zod schema validation, Winston secret redaction
- **Resilience**: `axios-retry`, `p-retry` (5 retries, 10–60s backoff), `p-queue` (concurrency 1), `rate-limiter-flexible`
- **Logging**: Winston with daily log rotation and automatic secret redaction
- **Scheduling**: `node-cron`
- **Testing**: Jest (unit + integration)

---

## 🚀 Quick Start

### 1. Clone & Install
```bash
git clone https://github.com/YOUR_USERNAME/linkedin-ai-agent.git
cd linkedin-ai-agent
npm install
```

### 2. Configure Environment
```bash
cp .env.example .env
# Fill in all values — see table below
```

### 3. API Keys You'll Need

| Service | How to get it | Auth method | Cost |
|---------|---------------|-------------|------|
| **OpenRouter** | [openrouter.ai](https://openrouter.ai) → Keys | `OPENROUTER_API_KEY` | **Free** (no card needed) |
| **LinkedIn** | [developer.linkedin.com](https://developer.linkedin.com) | OAuth 2.0 | Free |
| **NewsAPI** | [newsapi.org](https://newsapi.org) | `NEWS_API_KEY` header | Free (100 req/day) |
| **Hacker News** | No registration needed | Public REST | Free |
| **DEV.to** | No registration needed | Public REST | Free |
| **GitHub** | No registration needed | Public REST | Free (10 req/min) |

#### LinkedIn OAuth Setup
1. Create a LinkedIn Developer App at developer.linkedin.com
2. Add permissions: `w_member_social` and `r_liteprofile`
4. Fetch your Person URN: `GET https://api.linkedin.com/v2/me`

#### Choose your AI Model (OpenRouter)
```bash
# Free models — set OPENROUTER_MODEL in your .env:
meta-llama/llama-3.1-8b-instruct:free   # recommended
mistralai/mistral-7b-instruct:free
google/gemma-2-9b-it:free
```

### 4. Generate Keys
```bash
# Encryption key (exactly 32 chars)
node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"

# API secret (min 16 chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 5. Run

```bash
# 🔍 Dry run — preview posts without publishing
node src/index.js --run-now --dry-run

# 🚀 Single live run
node src/index.js --run-now

# ⏰ Start scheduler (posts on CRON_SCHEDULE, default: 9 AM daily)
npm start

# 🔧 Development with auto-restart
npm run dev
```

---

## ⚙️ Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENROUTER_API_KEY` | — | **Required** — get free at openrouter.ai |
| `OPENROUTER_MODEL` | `meta-llama/llama-3.1-8b-instruct:free` | AI model to use |
| `OPENROUTER_MAX_TOKENS` | `2048` | Max response tokens |
| `LINKEDIN_ACCESS_TOKEN` | — | **Required** — OAuth token |
| `LINKEDIN_PERSON_URN` | — | **Required** — `urn:li:person:XXXXX` |
| `NEWS_API_KEY` | — | **Required** — from newsapi.org |
| `ENCRYPTION_KEY` | — | **Required** — exactly 32 chars |
| `API_SECRET` | — | **Required** — min 16 chars |
| `CRON_SCHEDULE` | `0 9 * * *` | Post time (cron — default: 9 AM daily) |
| `MAX_POSTS_PER_DAY` | `2` | Hard cap (1–5) |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

---

## 🔒 Security Design

Security-first engineering throughout:

- **Fail-fast validation**: Zod schema validates all env vars at startup — exits with clear errors if misconfigured
- **Secrets**: All credentials loaded via env vars — never hardcoded, never logged raw
- **Encryption**: LinkedIn tokens stored with AES-256-GCM (IV + auth tag + ciphertext, base64-encoded)
- **Logging**: Winston automatically redacts API keys from all log output
- **Rate Limiting**: Per-service rate limiters (OpenRouter: 15/min, LinkedIn: 5/min, NewsAPI: 30/min)
- **Retries**: Exponential backoff on transient failures — 5 retries, 10s–60s delay, 429-aware
- **Content safety**: PII detection (email/SSN regex) + character limit check before any API call
- **Duplicate prevention**: `p-queue` with `concurrency: 1` ensures only one agent cycle runs at a time
- **Dry-run validation**: Model validates post via `dryRun=true` before calling live publish
- **Shutdown**: Graceful SIGTERM/SIGINT handling with double-signal guard

---

## 🧪 Testing

```bash
# Unit tests (no live API calls)
npx jest tests/unit

# Integration tests (requires OPENROUTER_API_KEY)
npx jest tests/integration

# Validate environment config only
npm run validate:env
```

---

## 📦 Project Structure

```
linkedin-ai-agent/
├── src/
│   ├── agents/
│   │   └── orchestrator.js         # Tool registry, queue, pre-flight guards, cycle runner
│   ├── config/
│   │   └── validateEnv.js          # Zod schema — fail-fast env validation
│   ├── middleware/
│   │   └── rateLimiter.js          # Per-service token bucket rate limiting
│   ├── services/
│   │   ├── claudeService.js        # OpenRouter agentic loop (OpenAI SDK format)
│   │   └── postTracker.js          # Daily post count tracking (JSON file)
│   ├── tools/
│   │   ├── trendSearchTool.js      # NewsAPI + HackerNews + DEV.to + GitHub (parallel)
│   │   └── linkedinPostTool.js     # UGC Posts API + PII validation + dry-run
│   ├── utils/
│   │   ├── encryption.js           # AES-256-GCM encrypt/decrypt utility
│   │   └── logger.js               # Winston with secret redaction + daily rotation
│   └── index.js                    # Entry point: scheduled & one-shot modes
├── tests/
│   ├── unit/                       # Jest unit tests
│   └── integration/                # Jest integration tests
├── data/
│   └── post-tracker.json           # Daily post count (auto-created)
├── .env.example                    # Environment variable template
├── .gitignore
└── package.json
```

---

## 🔌 Extending the Agent

### Add a new data source
1. Create `src/tools/mySourceTool.js` with a fetch function + `toolDefinition` export
2. Register in `src/agents/orchestrator.js`:
   ```js
   TOOL_REGISTRY['my_tool'] = myHandler;
   ALL_TOOL_DEFINITIONS.push(myToolDefinition);
   ```
3. Update the system prompt in `claudeService.js` to mention the tool

### Add a new publishing channel (e.g. Twitter/X)
1. Create `src/tools/twitterPostTool.js` following the same pattern as `linkedinPostTool.js`
2. Register in the orchestrator and update the system prompt

### Switch AI model
```bash
# In .env — swap to any OpenRouter model:
OPENROUTER_MODEL=mistralai/mistral-7b-instruct:free
# Or a paid model for higher quality:
OPENROUTER_MODEL=openai/gpt-4o
```

---

## 🚢 Production Deployment

| Concern | Recommendation |
|---------|---------------|
| **Runtime** | Node.js 22 LTS on AWS Lambda / Cloud Run / Fly.io |
| **Secrets** | AWS Secrets Manager / GCP Secret Manager / Doppler |
| **Logs** | CloudWatch / Datadog |
| **Scheduling** | AWS EventBridge / GCP Cloud Scheduler (replace node-cron) |

> Never use `.env` files in production — use your cloud provider's secret manager.

---

## 👨‍💻 Author

Built to demonstrate **production-ready Agentic AI engineering** — combining LLM tool-calling, multi-source real-time data, enterprise security patterns, and fully automated scheduling.

> 💼 Open to Software Engineer / AI Engineer roles. Connect with me on [LinkedIn](https://www.linkedin.com/in/YOUR_PROFILE)

---

## 📄 License

MIT — feel free to fork, extend, and build on this.
