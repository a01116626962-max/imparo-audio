# Imparo Audio (Gemini 3.8 TTS)

مستودع منفصل لاستضافة ملفات النطق الإيطالي (MP3 64kbps) لمشروع **Imparo** (المستويين A1 و A2) عبر **jsDelivr CDN**.

## التجهيز في 3 خطوات
1. أنشئ مستودع GitHub عام (Public) باسم `imparo-audio` تحت حسابك `a01116626962-max` وارفع ملفات هذا المجلد بداخله.
2. اذهب إلى **Settings → Secrets and variables → Actions → New repository secret** وأضف مفتاحاً واحداً فقط:
   - الاسم: `GEMINI_API_KEY`
   - القيمة: مفتاح Google AI Studio الخاص بك.
3. اذهب إلى تبويب **Actions → Sync Imparo Gemini 3.8 TTS Audio → Run workflow** لتشغيل أول دفعة فوراً (أو اتركه يعمل يومياً الساعة 4 فجراً بتوقيت القاهرة).

> **ملاحظة:** السكربت يقرأ Firestore مباشرة عبر REST API ويفحص `meta/sync` أولاً (قراءة واحدة فقط)، لذا لا تحتاج إلى إعداد `FIREBASE_SERVICE_ACCOUNT_JSON`.
