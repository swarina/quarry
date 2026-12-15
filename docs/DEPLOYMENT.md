# Deploying Quarry

Search is static files and runs anywhere. The criterion path (asking your own questions) is a
Cloudflare Worker with a D1 database behind its three ports, served from the same origin as the
site so there is no CORS on an endpoint that spends money (ADR-0028). The design and the Cloudflare
limits that shape it are in [ADR-0029](adr/0029-deploying-on-cloudflare-workers-with-d1.md).

It runs on Cloudflare's **free** plan, which needs no credit card: Workers Free (100,000
requests/day) and D1 Free (a 500 MB database, which the corpus of posting text fits). The only
cost is the Jev API when someone asks a genuinely new question, capped per request and per day.

The steps below need your Cloudflare account, your Jev key, and your store-encryption key, so they
are not something CI or a cloud session can do for you. They use `npx wrangler`, which needs only
Node (no global install). The repo's build and data commands need pnpm (`corepack enable`, then
`pnpm install` once in your clone).

## What is already in place

- The Worker lives in [`apps/worker`](../apps/worker): `src/index.ts` (the entry), `src/d1.ts`
  (the D1 adapter for all three ports), `wrangler.toml`, and `schema.sql`. It is verified under
  `wrangler dev` against a local D1; the only part a deploy proves for the first time is the ask
  route's real model call, which needs your key.
- The request handler and the three ports (`PostingSource`, `AnswerCache`, `BudgetStore`) are the
  same ones `pipeline serve-criteria` runs locally, with Node implementations tested in the repo.
- The built site emits a `_headers` file carrying the security policy (ADR-0028), which the
  deployment applies to every page and asset.

## 1. Create the D1 database

```sh
cd apps/worker
npx wrangler login                    # authorizes wrangler against your Cloudflare account
npx wrangler d1 create quarry-criteria
```

Paste the `database_id` it prints into `apps/worker/wrangler.toml`, replacing
`REPLACE_WITH_YOUR_DATABASE_ID`.

## 2. Get posting data, and build the index and the dump

The posting text lives in the private pipeline store. Restore the production snapshot if you have
the key (`QUARRY_STORE_KEY`, 32 bytes base64, and a token that can read the repo); each environment
variable and the command go on one line:

```sh
GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=swarina/quarry QUARRY_STORE_KEY='your-base64-key==' pnpm pipeline store pull --store data/pipeline.sqlite
```

No key, or you have never run the daily pipeline? Crawl a fresh store instead; crawling needs no
key and no secret:

```sh
pnpm pipeline crawl --store data/pipeline.sqlite --max-boards 20
```

Either way, your local checkout must be at least as new as the store's schema, so pull `main`
first if the store was made by the deployed pipeline (`git pull origin main && pnpm install`).
Then build the browser index and the D1 dump from the store:

```sh
pnpm pipeline index --store data/pipeline.sqlite --out data/index
pnpm pipeline export-criterion-data --store data/pipeline.sqlite --out data/criterion-postings.sql
```

Create the tables and load the dump into D1:

```sh
cd apps/worker
npx wrangler d1 execute quarry-criteria --remote --file=schema.sql
npx wrangler d1 execute quarry-criteria --remote --file=../../data/criterion-postings.sql
```

That full load is for the first time only. After it, the daily pipeline keeps D1 and the site
current (see "Keeping it current" below), loading only the postings that changed, because
reloading the whole table each day would write more rows than D1 Free allows in a day. The answer
cache and the daily budget are written at runtime and need no loading.

## 3. Build the site, set the secrets, and deploy

```sh
# From the repo root: build the site the Worker serves (emits dist/ and dist/_headers). The
# --index path is resolved from where you run this, so data/index (built in step 2) is correct.
# --base-url is where the site will answer, and is what the canonical link, og:url and
# sitemap.xml need; without it the build writes none of them and robots.txt loses its Sitemap
# line. Use the URL `wrangler deploy` prints, below.
pnpm --filter @quarry/site build --index data/index \
  --base-url https://quarry-criteria.<you>.workers.dev

cd apps/worker
npx wrangler secret put QUARRY_CRITERIA_SECRET   # any string of at least 24 characters, you pick it
npx wrangler secret put TYPESAFE_API_KEY          # from console.typesafe.ai/keys
npx wrangler deploy
```

Open the `https://quarry-criteria.<you>.workers.dev` URL it prints. The per-request and per-day
spend caps live in `wrangler.toml` under `[vars]` (defaults $0.10 and $2.00); set them deliberately
before the first deploy, because they are the backstop against a bug spending your money.

On a first deploy you do not know that URL yet. Either read your `workers.dev` subdomain off the
Cloudflare dashboard and build with it, or deploy once, note the URL it prints, then rebuild the
site with `--base-url` and deploy again. A value that is not an `http` or `https` origin fails the
build rather than shipping a canonical link that points nowhere.

## Keeping it current

The `Pipeline` workflow deploys after each complete daily run: it reads which postings D1 holds,
loads only the new, changed and removed ones, rebuilds the site around that run's index, and runs
`wrangler deploy`. A partial crawl deploys nothing, and the site's notice says how old its postings
are once that passes 36 hours. It needs two repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`: your account id, from the Workers overview in the Cloudflare dashboard.
- `CLOUDFLARE_API_TOKEN`: an API token with **Workers Scripts: Edit** and **D1: Edit** on that
  account (the "Edit Cloudflare Workers" template plus D1: Edit covers it).

```sh
gh secret set CLOUDFLARE_ACCOUNT_ID -R swarina/quarry
gh secret set CLOUDFLARE_API_TOKEN -R swarina/quarry
```

Until both are set, the deploy job warns and does nothing. It also stops, writing nothing, when
more than 15,000 postings changed since D1 was last loaded, since a daily load that large would
use up D1 Free's 100,000 rows written a day and leave the ask route unable to record answers
until 00:00 UTC. To catch up after that, start the workflow by hand just after 00:00 UTC with
`d1-max-changes` set higher. Up to about 24,000 changes fit in one day's writes; more than that
needs to be spread over several days with a lower value. Do not reload the full dump onto a
populated table: deleting and re-inserting every posting is itself more than a day's writes.

## Trying it locally first

`wrangler dev` runs the whole thing against a local D1, with no account and no spend, which is the
way to see it work before deploying:

```sh
cd apps/worker
printf 'QUARRY_CRITERIA_SECRET=a-local-dev-secret-of-32-characters\nTYPESAFE_API_KEY=unused-for-estimate\n' > .dev.vars
npx wrangler d1 execute quarry-criteria --local --file=schema.sql
npx wrangler d1 execute quarry-criteria --local --file=../../data/criterion-postings.sql
npx wrangler dev
```

`POST /criteria/estimate` with the bearer secret spends nothing and proves the path end to end;
`POST /criteria/ask` makes the real model call and needs a funded `TYPESAFE_API_KEY`. (`.dev.vars`
is gitignored.)

## Checking it

- Search works with no D1 and no secret; only the criterion path touches the database.
- Anyone the site is shown to can search but cannot ask: the path is closed behind the shared
  secret (ADR-0027, ADR-0028), which the page asks for and holds in memory only.
- A public version, open without a secret, needs per-IP quotas, a global cap, and a visible cost
  estimate first (ADR-0027). It is a product to design once the cost model has been seen in use.
