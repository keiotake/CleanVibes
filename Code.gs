function doGet(e) {
  try {
    // 動画機能が使えるGASかどうかの確認（フロントはこれが返るまで動画UIを出さない）
    if (e.parameter.video_support) {
      var vcb = e.parameter.callback || 'cb';
      // YouTubeサービスを追加していない間は false を返し、動画の欄を出さない
      return ContentService.createTextOutput(vcb + '({"videoSupport":' + (typeof YouTube !== 'undefined') + '})')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }

    // 写真アップロード結果の確認
    if (e.parameter.check_upload) {
      return handleCheckUpload(e);
    }

    // 写真をbase64で返す（行政報告書のWord埋め込み用）
    if (e.parameter.photo_b64) {
      return handlePhotoBase64(e);
    }

    // 通常のデータ取得
    var json = readData_() || '{"records":[],"members":[]}';
    var callback = e.parameter.callback;
    if (callback) {
      return ContentService.createTextOutput(callback + '(' + json + ')')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    return ContentService.createTextOutput(json)
      .setMimeType(ContentService.MimeType.JSON);
  } catch(err) {
    // 空の記録を返すとアプリが「0件」と信じて上書きする恐れがあるため、エラーとして返す
    var fallback = '{"error":true}';
    if (e.parameter && e.parameter.callback) {
      return ContentService.createTextOutput(e.parameter.callback + '(' + fallback + ')')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    return ContentService.createTextOutput(fallback)
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function handleCheckUpload(e) {
  var uploadId = e.parameter.check_upload;
  var callback = e.parameter.callback;
  var result;

  // 速度改善: まずCacheServiceを見る（スプレッドシートを開かずに済み大幅に速い）
  try {
    var cached = CacheService.getScriptCache().get('up_' + uploadId);
    if (cached) result = JSON.stringify({status: 'done', url: cached});
  } catch (errC) {}

  var ss, uploadsSheet;
  if (!result) {
    ss = SpreadsheetApp.getActiveSpreadsheet();
    uploadsSheet = ss.getSheetByName('Uploads');
  }
  if (!result && uploadsSheet) {
    var lastRow = uploadsSheet.getLastRow();
    if (lastRow > 0) {
      var data = uploadsSheet.getRange(1, 1, lastRow, 3).getValues();
      for (var i = data.length - 1; i >= 0; i--) {
        if (String(data[i][0]) === String(uploadId)) {
          result = JSON.stringify({status: 'done', url: String(data[i][1])});
          break;
        }
      }
    }
  }

  if (!result) {
    result = JSON.stringify({status: 'pending'});
  }

  if (callback) {
    return ContentService.createTextOutput(callback + '(' + result + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(result)
    .setMimeType(ContentService.MimeType.JSON);
}

// 報告書用: Drive写真をbase64で返す（JSONP）
function handlePhotoBase64(e) {
  var callback = e.parameter.callback;
  var out;
  try {
    var url = e.parameter.photo_b64;
    var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (resp.getResponseCode() === 200) {
      out = JSON.stringify({ b64: Utilities.base64Encode(resp.getContent()) });
    } else {
      out = JSON.stringify({ b64: null });
    }
  } catch (err) {
    out = JSON.stringify({ b64: null });
  }
  if (callback) {
    return ContentService.createTextOutput(callback + '(' + out + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(out).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    var action = e.parameter.action;

    if (action === 'upload_image') {
      return handleImageUpload(e);
    }

    // 動画: 分割チャンクの受信／結合してYouTubeへ限定公開投稿
    if (action === 'video_chunk') {
      return handleVideoChunk(e);
    }
    if (action === 'video_finalize') {
      return handleVideoFinalize(e);
    }

    // 行政報告メールのGmail下書きを作成
    if (action === 'report_draft') {
      return handleReportDraft(e);
    }

    // 通常のデータ保存
    writeData_(e.parameter.data || e.postData.contents);
    return ContentService.createTextOutput('ok')
      .setMimeType(ContentService.MimeType.TEXT);
  } catch(err) {
    return ContentService.createTextOutput('error')
      .setMimeType(ContentService.MimeType.TEXT);
  }
}

function handleImageUpload(e) {
  var imageData = e.parameter.image;
  var uploadId = e.parameter.uploadId;

  // 速度改善: フォルダIDはScriptPropertiesに控えて毎回の検索を省く。
  // 共有はフォルダに1回だけ設定し、中のファイルに継承させる（ファイルごとの
  // setSharingは1枚あたり0.5〜1秒かかっていた）
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty('photosFolderId');
  var folder = null;
  if (folderId) {
    try { folder = DriveApp.getFolderById(folderId); } catch (err) { folder = null; }
  }
  if (!folder) {
    var folders = DriveApp.getFoldersByName('CleanVibes_Photos');
    folder = folders.hasNext() ? folders.next() : DriveApp.createFolder('CleanVibes_Photos');
    props.setProperty('photosFolderId', folder.getId());
  }
  if (!props.getProperty('photosFolderShared')) {
    folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    props.setProperty('photosFolderShared', '1');
  }

  var base64 = imageData.replace(/^data:image\/[^;]+;base64,/, '');
  var decoded = Utilities.base64Decode(base64);
  var blob = Utilities.newBlob(decoded, 'image/jpeg', 'cv_' + uploadId + '.jpg');
  var file = folder.createFile(blob);

  var fileId = file.getId();
  var url = 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w800';

  // 速度改善: 結果をCacheServiceにも置く（確認ポーリングがシート全読みを省ける）。
  // シートへの追記は従来通り行い、キャッシュ切れ時の受け皿にする
  try { CacheService.getScriptCache().put('up_' + uploadId, url, 21600); } catch (errC) {}
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var uploadsSheet = ss.getSheetByName('Uploads');
  if (!uploadsSheet) {
    uploadsSheet = ss.insertSheet('Uploads');
  }
  uploadsSheet.appendRow([uploadId, url, fileId]);

  return ContentService.createTextOutput('ok')
    .setMimeType(ContentService.MimeType.TEXT);
}

// ==========================================
// 動画: 分割受信 → 結合 → YouTubeへ限定公開投稿
// 事前準備: GASエディタの「サービス +」で YouTube Data API v3 を追加しておくこと
// ==========================================
function getOrCreateFolder_(name) {
  var fs = DriveApp.getFoldersByName(name);
  return fs.hasNext() ? fs.next() : DriveApp.createFolder(name);
}

// チャンク受信: 一時フォルダに uploadId_番号 の名前で保存（再送時は同名を捨てて上書き）
function handleVideoChunk(e) {
  var folder = getOrCreateFolder_('CleanVibes_TmpChunks');
  var name = e.parameter.uploadId + '_' + e.parameter.idx;
  var old = folder.getFilesByName(name);
  while (old.hasNext()) old.next().setTrashed(true);
  var bytes = Utilities.base64Decode(e.parameter.data);
  folder.createFile(Utilities.newBlob(bytes, 'application/octet-stream', name));
  return ContentService.createTextOutput('ok')
    .setMimeType(ContentService.MimeType.TEXT);
}

// 結合してYouTubeへ投稿し、結果をUploadsシートへ書く（フロントはcheck_uploadで受け取る）
function handleVideoFinalize(e) {
  var uploadId = e.parameter.uploadId;
  var total = parseInt(e.parameter.total, 10);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var uploadsSheet = ss.getSheetByName('Uploads') || ss.insertSheet('Uploads');
  // 同じuploadIdが処理済みなら二重投稿しない（再送時の安全弁）
  var lastRow = uploadsSheet.getLastRow();
  if (lastRow > 0) {
    var done = uploadsSheet.getRange(1, 1, lastRow, 1).getValues();
    for (var di = 0; di < done.length; di++) {
      if (String(done[di][0]) === String(uploadId)) {
        return ContentService.createTextOutput('ok').setMimeType(ContentService.MimeType.TEXT);
      }
    }
  }
  try {
    var folder = getOrCreateFolder_('CleanVibes_TmpChunks');
    var all = [];
    for (var i = 0; i < total; i++) {
      var files = folder.getFilesByName(uploadId + '_' + i);
      if (!files.hasNext()) throw new Error('チャンク' + i + 'が未着です');
      all = all.concat(files.next().getBlob().getBytes());
    }
    var blob = Utilities.newBlob(all, e.parameter.mime || 'video/mp4', 'cleanvibes_' + uploadId + '.mp4');
    var video = YouTube.Videos.insert({
      snippet: { title: e.parameter.title || 'CleanVibes活動動画', description: e.parameter.desc || '' },
      status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false }
    }, 'snippet,status', blob);
    try { CacheService.getScriptCache().put('up_' + uploadId, 'https://youtu.be/' + video.id, 21600); } catch (errC) {}
    uploadsSheet.appendRow([uploadId, 'https://youtu.be/' + video.id, video.id]);
    for (var k = 0; k < total; k++) {
      var fs2 = folder.getFilesByName(uploadId + '_' + k);
      while (fs2.hasNext()) fs2.next().setTrashed(true);
    }
    return ContentService.createTextOutput('ok')
      .setMimeType(ContentService.MimeType.TEXT);
  } catch (err) {
    uploadsSheet.appendRow([uploadId, 'ERROR: ' + err.message, '']);
    return ContentService.createTextOutput('error')
      .setMimeType(ContentService.MimeType.TEXT);
  }
}

// ==========================================
// 行政報告メール: Gmail下書きを作成（Before/After写真を添付）
// ==========================================
function handleReportDraft(e) {
  try {
    var to = e.parameter.to || '';
    var cc = e.parameter.cc || '';
    var subject = e.parameter.subject || 'CleanVibes 活動報告';
    var body = e.parameter.body || '';
    var photos = [];
    try { photos = JSON.parse(e.parameter.photos || '[]'); } catch (pe) { photos = []; }

    var attachments = [];
    for (var i = 0; i < photos.length; i++) {
      try {
        var resp = UrlFetchApp.fetch(photos[i].url, { muteHttpExceptions: true, followRedirects: true });
        if (resp.getResponseCode() === 200) {
          attachments.push(resp.getBlob().setName(photos[i].name || ('photo_' + (i + 1) + '.jpg')));
        }
      } catch (ie) { /* skip this photo */ }
    }

    var opts = { attachments: attachments, name: 'CleanVibes 大竹' };
    if (cc) opts.cc = cc;
    var draft = GmailApp.createDraft(to, subject, body, opts);
    return ContentService.createTextOutput(JSON.stringify({ ok: true, id: draft.getId(), attached: attachments.length }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ==========================================
// 自動バックアップ（毎日トリガーで実行）
// ==========================================
function dailyBackup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var data = readData_();
  if (!data) return;

  var backupSheet = ss.getSheetByName('Backups');
  if (!backupSheet) {
    backupSheet = ss.insertSheet('Backups');
    backupSheet.getRange('A1').setValue('日時');
    backupSheet.getRange('B1').setValue('データ');
  }

  var now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  backupSheet.appendRow([now].concat(splitData_(data)));

  // 30世代まで保持（古いものを削除）
  var lastRow = backupSheet.getLastRow();
  if (lastRow > 31) {
    backupSheet.deleteRow(2);
  }
}

// トリガー設定（初回1回だけ実行）
function setupDailyBackup() {
  // 既存のトリガーを削除
  var triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function(t) {
    if (t.getHandlerFunction() === 'dailyBackup') {
      ScriptApp.deleteTrigger(t);
    }
  });
  // 毎日AM3時にバックアップ
  ScriptApp.newTrigger('dailyBackup')
    .timeBased()
    .atHour(3)
    .everyDays(1)
    .create();
}

// ==========================================
// 記録の保存場所
//  1つのセルには5万文字までしか入らないため、「データ保存」シートの1行目に分けて入れる。
//  A1=全体の文字数、B1から右=データ。まだ無い間は従来の「Clean Vibes」A1を読む。
//  従来のA1は切り替え時点の控えとして残し、書き換えない。
// ==========================================
var DATA_SHEET = 'データ保存';
var DATA_CHUNK = 40000;
var DATA_COLS = 25; // 最大100万文字

// 先頭の「~」は、数式や数値として解釈されるのを防ぐ印
function splitData_(text) {
  var out = [];
  for (var i = 0; i < text.length;) {
    var end = Math.min(i + DATA_CHUNK, text.length);
    var c = text.charCodeAt(end - 1);
    if (end < text.length && c >= 0xD800 && c <= 0xDBFF) end--; // 絵文字の途中で切らない
    out.push('~' + text.substring(i, end));
    i = end;
  }
  return out;
}

function readData_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(DATA_SHEET);
  if (sheet) {
    var row = sheet.getRange(1, 1, 1, DATA_COLS + 1).getValues()[0];
    if (row[0] !== '') {
      var text = row.slice(1).map(function(v) { return String(v).substring(1); }).join('');
      if (text.length !== Number(row[0])) throw new Error('保存データの長さが合いません');
      return text;
    }
  }
  return ss.getSheetByName('Clean Vibes').getRange('A1').getValue();
}

function writeData_(body) {
  var d = JSON.parse(body); // 壊れたデータや別の用途の送信で上書きしない
  if (!d || !Array.isArray(d.records) || !Array.isArray(d.members)) throw new Error('記録データではありません');
  var parts = splitData_(body);
  if (parts.length > DATA_COLS) throw new Error('データが大きすぎます');
  var row = [body.length].concat(parts);
  while (row.length < DATA_COLS + 1) row.push('');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(DATA_SHEET) || ss.insertSheet(DATA_SHEET);
    if (sheet.getMaxColumns() < row.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), row.length - sheet.getMaxColumns());
    sheet.getRange(1, 1, 1, row.length).setValues([row]);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
}

// 公開の前にエディタで1回実行する。読むだけで、記録は変わらない
function checkStorage() {
  var d = JSON.parse(readData_());
  Logger.log('OK 記録' + d.records.length + '件・メンバー' + d.members.length + '人・支援' + (d.supports || []).length + '件');
}
