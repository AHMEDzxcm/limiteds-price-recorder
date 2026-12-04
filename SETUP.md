# Limiteds Tracker: 24/7 price recorder (free)

Once an hour, GitHub runs `record.mjs`. It reads the live price of every limited the game tracks from the public Roblox catalog, then saves a point into the game's price history. Graphs keep filling even when nobody is in the game.

## 1. Make the Roblox API key (about 2 min)
1. Open https://create.roblox.com/dashboard/credentials?activeTab=ApiKeysTab (Creator Hub → **API Keys** page), then click **Create API Key**.
2. Name it `Price recorder`.
3. Under **Access Permissions**, pick **Data Stores (universe-datastores)**, then pick the **Limiteds Tracker** experience.
4. Turn on these operations: **List entries, Read entry, Create entry, Update entry**.
5. Under **Security**, add the IP `0.0.0.0/0`. GitHub's servers change IPs, so this must allow all.
6. Leave **Expiration** off, then click **Save & Generate Key**. Copy the key; you only see it once.

## 2. Make the GitHub repo (about 3 min)
1. Sign in at **github.com → New repository**.
2. Name it `limiteds-price-recorder` and make it **Public**. Public repos get free unlimited Actions minutes, and your key stays hidden in Secrets either way.
3. Click **Add file → Upload files**, upload `record.mjs`, then commit.
4. Click **Add file → Create new file**.
   - In the name box, type exactly `.github/workflows/record-prices.yml`.
   - Paste in the contents of the `record-prices.yml` file from this folder (`.github\workflows\record-prices.yml`), then commit.

## 3. Add the key
1. Open the repo's **Settings → Secrets and variables → Actions → New repository secret**.
2. Set Name to `ROBLOX_API_KEY` and paste the key as the Secret.

## 4. Test it
1. Open **Actions → Record limited prices → Run workflow**.
2. Open the run when it finishes. The log should end with a `history:` line that counts items as `"written"`.
3. After that it runs by itself every hour.

## Good to know
- It records the items the game has seen: anything opened, scanned or shown on a Market page, in the live game or in Studio. The list grows as people use the game.
- Graphs need a few hours before they show a shape. Top gainers and Biggest drops need a full day.
- GitHub pauses hourly jobs in a repo with no activity for 60 days and emails you first. Click the link in that email (or **Actions → Enable workflow**) to keep it going.
- Never paste the API key anywhere else. If it leaks, delete it on the API Keys page and make a new one.
