# Social Hub

موقع خاص فيك لإدارة وجدولة السوشيال ميديا لكل تطبيقاتك: مشروع لكل تطبيق، وجوّا كل مشروع قنواته، وجدول للبوستات، وإحصائيات. وبتقدر تربطه في Claude عشان يجدولك من المحادثة.

- **المنصات:** Instagram، Threads، X، YouTube Shorts، TikTok، Reddit (بيجهزلك رابط جاهز للنشر)
- **الاستضافة:** مجانية على Cloudflare (Workers + D1 + KV أو R2)، والنشر تلقائي من GitHub Actions، يعني ما بتحتاج كمبيوتر
- **Claude:** فيه MCP server، والرابط تبعه موجود بصفحة الإعدادات

---

## خطواتك (مرة وحدة)

### 1) Cloudflare — حوالي ١٠ دقائق
1. سجّل حساب مجاني على https://dash.cloudflare.com/sign-up
2. افتح **Workers & Pages** مرة وحدة. إذا طلب منك تختار اسم لـ `workers.dev` subdomain، اختار أي اسم.
3. انسخ الـ **Account ID** (موجود بصفحة Workers & Pages على الجنب، أو من رابط الداشبورد).
4. **My Profile → API Tokens → Create Token** → اختار قالب **Edit Cloudflare Workers** → اضغط **+ Add more** وأضف: `Account · D1 · Edit` → **Create Token** وانسخه.

### 2) GitHub Secrets
من الـ repo: **Settings → Secrets and variables → Actions → New repository secret**، وأضف:

| الاسم | القيمة |
|---|---|
| `CLOUDFLARE_API_TOKEN` | التوكن من الخطوة 1 |
| `CLOUDFLARE_ACCOUNT_ID` | الـ Account ID |
| `ADMIN_PASSWORD` | كلمة سر قوية للدخول على الموقع |

### 3) النشر
**Actions → Deploy Social Hub → Run workflow**. لما يخلص، رابط موقعك بيطلع بملخص التشغيل (`https://social-hub.<اسمك>.workers.dev`).
افتحه من Safari ← سجّل دخول ← **Share → Add to Home Screen**.

### 4) ربط Claude
بالموقع: **الإعدادات ← ربط Claude ← نسخ الرابط**. وبعدها في claude.ai: **Settings → Connectors → Add custom connector**، والصق الرابط.

---

## مفاتيح المنصات (كل منصة لحالها، وبأي وقت)

لكل منصة: بتعمل تطبيق مطوّر، وبتحط فيه رابط الـ **Redirect** من صفحة الإعدادات بموقعك، وبتضيف المفاتيح كـ GitHub Secrets، وبعدها بتعيد تشغيل الـ workflow.
روابط الـ Privacy والـ Terms اللي بتطلبها المنصات: `https://<موقعك>/privacy` و `https://<موقعك>/terms`

### Instagram — `INSTAGRAM_APP_ID` و `INSTAGRAM_APP_SECRET`
1. لازم حساب إنستغرام يكون **Professional** (Creator أو Business).
2. https://developers.facebook.com/apps → **Create app** → اختار use case اسمه **Manage messaging & content on Instagram**.
3. **API setup with Instagram login** ← انسخ **Instagram app ID** و **Instagram app secret** ← وتحت **Set up Instagram business login** حط رابط الـ Redirect.
4. **App roles → Roles → Add People → Instagram Tester**، وضيف حسابك. بعدها اقبل الدعوة من إنستغرام: **Settings → Website permissions → Apps and websites → Tester invites**.

### Threads — `THREADS_APP_ID` و `THREADS_APP_SECRET`
1. بنفس الموقع: **Create app** → use case **Access the Threads API**.
2. **Use cases → Customize → Settings**: حط رابط الـ Redirect بـ Callback URL، وانسخ **Threads app ID / secret**.
3. **App roles → Add Threads Tester**، وبعدها اقبل الدعوة من Threads: **Settings → Account → Website permissions → Invites**.

### X — `X_CLIENT_ID` و `X_CLIENT_SECRET`
1. https://developer.x.com → **Projects & Apps** → اعمل تطبيق.
2. **User authentication settings → Set up**: اختار OAuth 2.0، ونوع التطبيق **Web App**، والصلاحيات **Read and write**، وحط Callback URL (رابط الـ Redirect) وWebsite URL (رابط موقعك).
3. انسخ **OAuth 2.0 Client ID و Client Secret**.
4. النشر على X بيكلّف رصيد (حوالي $0.015 للبوست، و$0.20 إذا فيه رابط). اشحن من **Billing → Credits**. الحسابات الجديدة بتاخذ رصيد مجاني.

### YouTube — `GOOGLE_CLIENT_ID` و `GOOGLE_CLIENT_SECRET`
1. https://console.cloud.google.com → اعمل مشروع جديد → **APIs & Services → Library** → فعّل **YouTube Data API v3**.
2. **OAuth consent screen** (Google Auth Platform): اختار External، وعبّي الاسم وإيميلك، وحط روابط الـ Privacy والـ Terms.
3. **Clients → Create client → Web application** → تحت **Authorized redirect URIs** حط رابط الـ Redirect → انسخ الـ ID والـ Secret.
4. **مهم:** من **Audience** اضغط **Publish app** (In production). لو ضل على Testing، جوجل بتفصل الربط كل ٧ أيام. وبتطلعلك شاشة «unverified app» وقت الربط، اضغط **Advanced → Continue**.
5. لحد ما يوتيوب يوافق على المراجعة، الفيديوهات بتنرفع **خاصة**. قدّم على المراجعة المجانية من هون: https://support.google.com/youtube/contact/yt_api_form

### TikTok — `TIKTOK_CLIENT_KEY` و `TIKTOK_CLIENT_SECRET`
1. https://developers.tiktok.com → **Manage apps → Connect an app**.
2. أضف المنتجين **Login Kit** و **Content Posting API**، والصلاحيات: `user.info.basic`، `user.info.stats`، `video.upload`، `video.publish`.
3. بـ Login Kit حط رابط الـ Redirect، وحط روابط الموقع والـ Privacy والـ Terms.
4. انسخ **Client key / secret**. للتجربة قبل الموافقة استخدم **Sandbox** وضيف حسابك كـ Target user.
5. الوضع الافتراضي إنه الفيديو بيوصلك **كمسودة** على تيك توك، وبتكمّل النشر من التطبيق. بعد ما تنقبل مراجعة Content Posting API، غيّر القناة لـ **نشر مباشر** من صفحة القنوات.

### Reddit
ما بيحتاج مفاتيح. بتضيف اسم الـ subreddit من صفحة القنوات، ووقت النشر بيجيك زر «افتح وانشر» والبوست جاهز.

---

## Developer notes

- `src/index.ts` — routing, cookie auth (`ADMIN_PASSWORD`), REST API, media serving with Range support, OAuth routes, cron entry.
- `src/core.ts` — data access, post validation, scheduler (cron every minute; daily stats + media cleanup at 03:00 UTC).
- `src/platforms.ts` — OAuth, token refresh, publish + status polling, stats per platform.
- `src/storage.ts` — R2 if bound, otherwise KV with 20 MB chunks.
- `src/mcp.ts` — stateless Streamable HTTP MCP endpoint at `/mcp/<token>`.
- `public/index.html` — the whole UI (vanilla JS, RTL, PWA).
- `scripts/deploy.mjs` — idempotent provisioning + deploy + secret sync (run by `.github/workflows/deploy.yml`).

Local dev: `npm i && echo ADMIN_PASSWORD=dev > .dev.vars && npx wrangler d1 execute social-hub --local --file=schema.sql && npx wrangler dev`
