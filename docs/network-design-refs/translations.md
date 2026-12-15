# Network design: translation review table

**Status: PENDING NATIVE-SPEAKER REVIEW**

> No native-speaker approval has been recorded yet. No translation in this table is approved.

## Purpose

This table lists every new or changed string of the Mobile app's network design work (offline, slow and server-down notices, load-failure titles,
the submission outcome screens, the upload restart notice, the draft card and the "Can't connect" screen bodies) in all six supported languages, so
that a native speaker of each language can check them.

Source: every value below is copied unchanged from `apps/mobile/src/data/i18n.json`. Placeholders such as `{{n}}`, `{{id}}` and `{{date}}` are part of
the text and are filled in by the app. The key list is the one `apps/mobile/src/lib/__tests__/networkDesign.test.js` requires: its 35 `NEW_KEYS` and
`cc_body_offline`, `cc_body_server` and `cc_body_generic`.

This document was recreated because the original was never committed to the repository. If the original is found, compare it with this one.

## How to review

1. Read your language's column for each key.
2. Write any problem or suggested wording in "Reviewer notes". Do not edit the translation values in this table: changes are made in `i18n.json`.
3. Fill in "Review status" for the key (for example: OK, Needs change).
4. Record your sign-off in the table at the end.

## Strings

| Key | EN | HI | AR | DE | JA | ZH-CN | Review status | Reviewer notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `net_offline_text` | Connect to the internet to continue. | जारी रखने के लिए इंटरनेट से जुड़ें। | اتصل بالإنترنت للمتابعة. | Stellen Sie eine Internetverbindung her, um fortzufahren. | 続行するにはインターネットに接続してください。 | 请连接互联网后继续。 |   |   |
| `net_server_down_text` | Please try again in a moment. | कृपया थोड़ी देर बाद फिर कोशिश करें। | يرجى المحاولة بعد قليل. | Bitte versuchen Sie es gleich noch einmal. | しばらくしてからもう一度お試しください。 | 请稍后重试。 |   |   |
| `net_slow_text` | Things may take a little longer to load. | चीज़ें लोड होने में थोड़ा ज़्यादा समय लग सकता है। | قد يستغرق تحميل الأشياء وقتًا أطول قليلًا. | Das Laden kann etwas länger dauern. | 読み込みに少し時間がかかる場合があります。 | 加载可能需要稍长时间。 |   |   |
| `net_submit_offline` | Connect to the internet to submit. | सबमिट करने के लिए इंटरनेट से जुड़ें। | اتصل بالإنترنت للإرسال. | Zum Senden mit dem Internet verbinden. | 送信するにはインターネットに接続してください。 | 请连接网络后提交。 |   |   |
| `net_opens_online` | Opens when you're online | ऑनलाइन होने पर खुलेगा | يُفتح عند الاتصال بالإنترنت | Öffnet sich, sobald Sie online sind | オンラインになると開けます | 联网后可打开 |   |   |
| `net_cached_note` | Showing what was saved on this phone. | इस फ़ोन में सहेजा हुआ दिखाया जा रहा है। | يتم عرض ما حُفظ على هذا الهاتف. | Auf diesem Telefon gespeicherte Daten werden angezeigt. | この端末に保存された内容を表示しています。 | 正在显示本机保存的内容。 |   |   |
| `lf_title_requests` | Couldn't load your requests | आपके अनुरोध लोड नहीं हो सके | تعذّر تحميل طلباتك | Anfragen konnten nicht geladen werden | リクエストを読み込めませんでした | 无法加载您的申请 |   |   |
| `lf_title_request` | Couldn't load this request | यह अनुरोध लोड नहीं हो सका | تعذّر تحميل هذا الطلب | Diese Anfrage konnte nicht geladen werden | このリクエストを読み込めませんでした | 无法加载此申请 |   |   |
| `lf_title_tracking` | Couldn't load tracking | ट्रैकिंग लोड नहीं हो सकी | تعذّر تحميل التتبع | Verfolgung konnte nicht geladen werden | 追跡情報を読み込めませんでした | 无法加载跟踪信息 |   |   |
| `lf_title_documents` | Couldn't load your documents | आपके दस्तावेज़ लोड नहीं हो सके | تعذّر تحميل مستنداتك | Dokumente konnten nicht geladen werden | 書類を読み込めませんでした | 无法加载您的文件 |   |   |
| `lf_title_home` | Couldn't load Home | होम लोड नहीं हो सका | تعذّر تحميل الصفحة الرئيسية | Startseite konnte nicht geladen werden | ホームを読み込めませんでした | 无法加载首页 |   |   |
| `lf_title_notifications` | Couldn't load notifications | सूचनाएँ लोड नहीं हो सकीं | تعذّر تحميل الإشعارات | Benachrichtigungen konnten nicht geladen werden | 通知を読み込めませんでした | 无法加载通知 |   |   |
| `lf_title_cases` | Couldn't load your cases | आपके केस लोड नहीं हो सके | تعذّر تحميل حالاتك | Fälle konnten nicht geladen werden | 案件を読み込めませんでした | 无法加载您的病例 |   |   |
| `lf_title_generic` | Couldn't load this screen | यह स्क्रीन लोड नहीं हो सकी | تعذّر تحميل هذه الشاشة | Dieser Bildschirm konnte nicht geladen werden | この画面を読み込めませんでした | 无法加载此页面 |   |   |
| `lf_title_server` | Can't reach Humancare World Wide | Humancare World Wide से जुड़ नहीं पा रहे | لا يمكن الوصول إلى Humancare World Wide | Humancare World Wide ist nicht erreichbar | Humancare World Wide に接続できません | 无法连接 Humancare World Wide |   |   |
| `lf_title_slow` | This is taking too long | इसमें बहुत समय लग रहा है | يستغرق هذا وقتًا طويلًا | Das dauert zu lange | 時間がかかりすぎています | 耗时过长 |   |   |
| `cc_safe` | Your saved session is safe | आपका सहेजा हुआ सत्र सुरक्षित है | جلستك المحفوظة آمنة | Ihre gespeicherte Sitzung ist sicher | 保存されたセッションは安全です | 您保存的登录状态是安全的 |   |   |
| `sub_lost_title` | We couldn't confirm that this went through. | हम पुष्टि नहीं कर सके कि यह पूरा हुआ। | لم نتمكن من تأكيد اكتمال هذا. | Wir konnten nicht bestätigen, dass der Vorgang durchgeführt wurde. | 処理が完了したか確認できませんでした。 | 无法确认操作是否成功。 |   |   |
| `sub_lost_text` | Please try again. We check first, so it is never sent twice. | कृपया फिर कोशिश करें। हम पहले जाँच करते हैं, इसलिए यह कभी दो बार नहीं भेजा जाता। | يرجى المحاولة مرة أخرى. نتحقق أولًا، لذلك لا يُرسل أبدًا مرتين. | Bitte versuchen Sie es erneut. Wir prüfen zuerst, sodass nie doppelt gesendet wird. | もう一度お試しください。先に確認するため、二重送信されることはありません。 | 请重试。我们会先核实，因此绝不会重复发送。 |   |   |
| `sub_sent_title` | Your request was already sent. | आपका अनुरोध पहले ही भेजा जा चुका है। | تم إرسال طلبك بالفعل. | Ihre Anfrage wurde bereits gesendet. | リクエストはすでに送信されています。 | 您的申请已发送。 |   |   |
| `sub_sent_text` | Please check My Requests before sending it again. | दोबारा भेजने से पहले कृपया मेरे अनुरोध देखें। | يرجى مراجعة طلباتي قبل إرساله مرة أخرى. | Bitte prüfen Sie „Meine Anfragen“, bevor Sie sie erneut senden. | 再送信する前に「マイリクエスト」をご確認ください。 | 请在再次发送前查看“我的申请”。 |   |   |
| `sub_open_requests` | Open My Requests | मेरे अनुरोध खोलें | فتح طلباتي | Meine Anfragen öffnen | マイリクエストを開く | 打开我的申请 |   |   |
| `sub_received_title` | Your request was received | आपका अनुरोध प्राप्त हो गया | تم استلام طلبك | Ihre Anfrage ist eingegangen | リクエストを受け付けました | 已收到您的申请 |   |   |
| `sub_request_ref` | Request {{id}} | अनुरोध {{id}} | الطلب {{id}} | Anfrage {{id}} | リクエスト {{id}} | 申请 {{id}} |   |   |
| `sub_docs_missing_title` | Documents not uploaded | दस्तावेज़ अपलोड नहीं हुए | لم يتم رفع المستندات | Dokumente nicht hochgeladen | 書類がアップロードされていません | 文件未上传 |   |   |
| `sub_docs_missing_one` | 1 file wasn't sent. Try again to finish. | 1 फ़ाइल नहीं भेजी गई। पूरा करने के लिए फिर कोशिश करें। | لم يتم إرسال ملف واحد. حاول مرة أخرى للإنهاء. | 1 Datei wurde nicht gesendet. Versuchen Sie es erneut, um abzuschließen. | 1件のファイルが未送信です。再試行して完了してください。 | 1 个文件未发送。请重试以完成。 |   |   |
| `sub_docs_missing_two` | 2 files weren't sent. Try again to finish. | 2 फ़ाइलें नहीं भेजी गईं। पूरा करने के लिए फिर कोशिश करें। | لم يتم إرسال ملفين. حاول مرة أخرى للإنهاء. | 2 Dateien wurden nicht gesendet. Versuchen Sie es erneut, um abzuschließen. | 2件のファイルが未送信です。再試行して完了してください。 | 2 个文件未发送。请重试以完成。 |   |   |
| `sub_docs_missing_few` | {{n}} files weren't sent. Try again to finish. | {{n}} फ़ाइलें नहीं भेजी गईं। पूरा करने के लिए फिर कोशिश करें। | لم يتم إرسال {{n}} ملفات. حاول مرة أخرى للإنهاء. | {{n}} Dateien wurden nicht gesendet. Versuchen Sie es erneut, um abzuschließen. | {{n}}件のファイルが未送信です。再試行して完了してください。 | {{n}} 个文件未发送。请重试以完成。 |   |   |
| `sub_docs_missing_many` | {{n}} files weren't sent. Try again to finish. | {{n}} फ़ाइलें नहीं भेजी गईं। पूरा करने के लिए फिर कोशिश करें। | لم يتم إرسال {{n}} ملفًا. حاول مرة أخرى للإنهاء. | {{n}} Dateien wurden nicht gesendet. Versuchen Sie es erneut, um abzuschließen. | {{n}}件のファイルが未送信です。再試行して完了してください。 | {{n}} 个文件未发送。请重试以完成。 |   |   |
| `sub_docs_missing_other` | {{n}} files weren't sent. Try again to finish. | {{n}} फ़ाइलें नहीं भेजी गईं। पूरा करने के लिए फिर कोशिश करें। | لم يتم إرسال {{n}} ملف. حاول مرة أخرى للإنهاء. | {{n}} Dateien wurden nicht gesendet. Versuchen Sie es erneut, um abzuschließen. | {{n}}件のファイルが未送信です。再試行して完了してください。 | {{n}} 个文件未发送。请重试以完成。 |   |   |
| `sub_return_home` | Return home | होम पर लौटें | العودة إلى الرئيسية | Zur Startseite | ホームに戻る | 返回首页 |   |   |
| `up_restart_text` | Tap Try again so nothing is sent twice. | फिर कोशिश करें दबाएँ, ताकि कुछ भी दो बार न भेजा जाए। | اضغط على حاول مرة أخرى حتى لا يُرسل شيء مرتين. | Tippen Sie auf „Erneut versuchen“, damit nichts doppelt gesendet wird. | 二重送信を防ぐため「再試行」をタップしてください。 | 请点按“重试”，以免重复发送。 |   |   |
| `up_available_after_check` | Available after the check. | जाँच के बाद उपलब्ध। | متاح بعد التحقق. | Nach der Prüfung verfügbar. | 確認後にご利用いただけます。 | 核实后可用。 |   |   |
| `up_docs_count` | Documents · {{n}} | दस्तावेज़ · {{n}} | المستندات · {{n}} | Dokumente · {{n}} | 書類・{{n}}件 | 文件 · {{n}} |   |   |
| `draft_card_meta` | Saved {{date}} · Nothing has been sent | {{date}} को सहेजा · अभी कुछ भेजा नहीं गया | حُفظ في {{date}} · لم يُرسل شيء | Gespeichert am {{date}} · Nichts wurde gesendet | {{date}} に保存・まだ何も送信されていません | 保存于 {{date}} · 尚未发送任何内容 |   |   |
| `cc_body_offline` | No internet connection. Connect to the internet and we will continue automatically. | इंटरनेट कनेक्शन नहीं है। इंटरनेट से जुड़ें, हम अपने आप आगे बढ़ेंगे। | لا يوجد اتصال بالإنترنت. اتصل بالإنترنت وسنتابع تلقائيًا. | Keine Internetverbindung. Stellen Sie eine Verbindung her, dann fahren wir automatisch fort. | インターネットに接続されていません。接続されると自動的に続行します。 | 无网络连接。连接互联网后将自动继续。 |   |   |
| `cc_body_server` | We can't reach Humancare World Wide servers right now. We will continue automatically when they are back. | हम अभी Humancare World Wide सर्वर से जुड़ नहीं पा रहे हैं। सर्वर वापस आते ही हम अपने आप आगे बढ़ेंगे। | لا يمكننا الوصول إلى خوادم Humancare World Wide الآن. سنتابع تلقائيًا عند عودتها. | Die Server von Humancare World Wide sind derzeit nicht erreichbar. Sobald sie wieder verfügbar sind, fahren wir automatisch fort. | 現在 Humancare World Wide のサーバーに接続できません。復旧すると自動的に続行します。 | 目前无法连接 Humancare World Wide 服务器。服务器恢复后将自动继续。 |   |   |
| `cc_body_generic` | We could not check your saved session. We will continue automatically when the connection is back. | हम आपका सहेजा हुआ सत्र जाँच नहीं सके। कनेक्शन लौटते ही हम अपने आप आगे बढ़ेंगे। | تعذّر علينا التحقق من جلستك المحفوظة. سنتابع تلقائيًا عند عودة الاتصال. | Ihre gespeicherte Sitzung konnte nicht geprüft werden. Sobald die Verbindung wieder besteht, fahren wir automatisch fort. | 保存されたセッションを確認できませんでした。接続が回復すると自動的に続行します。 | 无法检查您保存的登录状态。网络恢复后将自动继续。 |   |   |

## Reviewer sign-off

No approval has been recorded. Fill in one row per reviewer and language.

| Reviewer name | Language | Date | Approval (Approved / Changes requested) | Notes |
| --- | --- | --- | --- | --- |
|   | EN |   |   |   |
|   | HI |   |   |   |
|   | AR |   |   |   |
|   | DE |   |   |   |
|   | JA |   |   |   |
|   | ZH-CN |   |   |   |
