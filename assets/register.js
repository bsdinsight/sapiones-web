/* Sapiones — Đăng ký miễn phí (self-serve workspace)
 * Flow: Email công ty + tên + tên công ty (+SĐT/tỉnh) → mã 6 số qua EMAIL + đặt mật khẩu
 *       → tạo workspace <id>.sapiones.com (~15–25s) → redirect, login = email + mật khẩu.
 *
 * BACKEND (provision-api, session Sapiones):
 *   GET  {API_BASE}/subdomain/check?name=<text>&from_company=<0|1>   // realtime, luôn 200
 *        from_company=1: input là TÊN CÔNG TY (strip token pháp lý → gợi ý slug ban đầu)
 *        from_company=0: input là SLUG user đang gõ/sửa (chỉ sanitize)
 *        → { ok, available, slug, url }                       // available=true
 *        → { ok, available:false, slug, reason, message }     // reason: invalid|reserved|taken
 *        rate-limit 60 req/phút/IP.
 *   POST {API_BASE}/register/start  { email, name, company, province?, phone?, subdomain? }
 *        → { ok, request_id, expires_in }                    // gửi mã qua email
 *        subdomain optional (bỏ trống → backend tự suy từ company)
 *        lỗi: email_invalid · company_required · rate_limited · mail_failed
 *             · subdomain_required(400) · subdomain_reserved(400) · subdomain_taken(409)
 *   POST {API_BASE}/register/verify { request_id, code, password }
 *        → { ok, tenant_id, url }   (url = https://<slug>.sapiones.com)  // ~15–25s
 *        lỗi: request_invalid · otp_expired · otp_wrong · too_many · provision_failed
 *   CORS chỉ cho https://sapiones.com + www → KHÔNG test được từ localhost (đúng ý đồ).
 */
(function () {
  'use strict';

  var API_BASE = 'https://register.sapiones.com/v1';
  var DEMO_MODE = false; // backend LIVE (register.sapiones.com)

  var $ = function (id) { return document.getElementById(id); };
  var state = { email: '', name: '', company: '', province: '', phone: '', password: '', request_id: '', subdomain: '' };

  // subdomain picker state
  var subEl, subWrap, subStatus, subHintDefault = '';
  var subUserEdited = false;   // user đã tự sửa slug → không auto-ghi đè từ tên công ty
  var subOk = true;            // slug hiện tại còn trống? (chỉ chặn submit khi field có giá trị mà !subOk)
  var subChecking = false;     // đang gọi API check

  var step1 = $('step1'), step2 = $('step2'), step3 = $('step3');
  var bars = [$('bar1'), $('bar2'), $('bar3')];
  if (DEMO_MODE) { var df = $('demoFlag'); if (df) df.classList.remove('hidden'); }

  function showStep(n) {
    [step1, step2, step3].forEach(function (el, i) { el.classList.toggle('hidden', i !== n - 1); });
    bars.forEach(function (b, i) { b.classList.toggle('on', i < n); });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function showErr(el, msg) { el.textContent = msg; el.classList.add('show'); }
  function clearErr(el) { el.textContent = ''; el.classList.remove('show'); }
  function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }

  function post(path, body) {
    if (DEMO_MODE) {
      return new Promise(function (res) {
        setTimeout(function () {
          if (path === '/register/start') res({ ok: true, request_id: 'demo' });
          else { var id = 'ws-' + Math.random().toString(36).slice(2, 7); res({ ok: true, tenant_id: id, url: 'https://' + id + '.sapiones.com' }); }
        }, 700);
      });
    }
    return fetch(API_BASE + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) { return r.json().then(function (j) { j._status = r.status; return j; }); });
  }

  // ===== SUBDOMAIN PICKER =====
  function debounce(fn, ms) { var t; return function () { var a = arguments, c = this; clearTimeout(t); t = setTimeout(function () { fn.apply(c, a); }, ms); }; }

  // sanitize nhẹ khi gõ (bỏ dấu tiếng Việt, hạ chữ, ký tự lạ → '-'); KHÔNG collapse/trim để không phá lúc gõ dở
  function slugifyClient(s) {
    return (s || '').toString().toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9-]+/g, '-');
  }
  function slugifyFinal(s) { return slugifyClient(s).replace(/-+/g, '-').replace(/^-+|-+$/g, ''); }

  function getCheck(name, fromCompany) {
    if (DEMO_MODE) {
      return new Promise(function (res) {
        setTimeout(function () {
          var slug = slugifyFinal(name);
          if (slug.length < 3) return res({ ok: true, available: false, slug: slug, reason: 'invalid', message: 'Tên workspace cần ≥3 ký tự chữ/số. Vui lòng nhập lại.' });
          if (['www', 'api', 'demo', 'register', 'admin', 'app', 'mail', 'tuyendung'].indexOf(slug) >= 0)
            return res({ ok: true, available: false, slug: slug, reason: 'reserved', message: 'Tên này được giữ chỗ, vui lòng chọn tên khác.' });
          res({ ok: true, available: true, slug: slug, url: 'https://' + slug + '.sapiones.com' });
        }, 350);
      });
    }
    var u = API_BASE + '/subdomain/check?name=' + encodeURIComponent(name) + '&from_company=' + (fromCompany ? 1 : 0);
    return fetch(u, { method: 'GET' }).then(function (r) { return r.json(); });
  }

  function setSubStatus(kind, text) { if (!subStatus) return; subStatus.className = 'reg-hint' + (kind ? ' ' + kind : ''); subStatus.textContent = text; }
  function setSubWrap(cls) { if (!subWrap) return; subWrap.classList.remove('ok', 'bad'); if (cls) subWrap.classList.add(cls); }

  function applyCheckResult(j) {
    subChecking = false;
    if (!j || !j.ok) { subOk = true; setSubWrap(''); setSubStatus('', 'Không kiểm tra được địa chỉ, thử lại sau giây lát.'); return; }
    state.subdomain = j.slug || '';
    subOk = !!j.available;
    if (subOk) { setSubWrap('ok'); setSubStatus('ok', '✓ ' + j.slug + '.sapiones.com — địa chỉ còn trống'); }
    else { setSubWrap('bad'); setSubStatus('bad', j.message || 'Địa chỉ này không dùng được.'); }
  }

  // gõ tên công ty → gợi ý slug (chỉ khi user chưa tự sửa slug)
  var suggestFromCompany = debounce(function () {
    if (subUserEdited || !subEl) return;
    var company = ($('f-company').value || '').trim();
    if (company.length < 2) { setSubWrap(''); setSubStatus('', subHintDefault); return; }
    subChecking = true; setSubStatus('checking', 'Đang tạo địa chỉ workspace…');
    getCheck(company, 1).then(function (j) {
      if (subUserEdited) return;             // user bắt đầu sửa trong lúc chờ
      if (j && j.slug) subEl.value = j.slug;
      applyCheckResult(j);
    }).catch(function () { subChecking = false; });
  }, 550);

  // user sửa slug → check (from_company=0)
  var checkEditedSlug = debounce(function () {
    if (!subEl) return;
    var v = subEl.value.trim();
    if (v.length === 0) { subUserEdited = false; subOk = true; state.subdomain = ''; setSubWrap(''); setSubStatus('', subHintDefault); return; }
    subChecking = true; setSubStatus('checking', 'Đang kiểm tra…');
    getCheck(v, 0).then(applyCheckResult).catch(function () { subChecking = false; });
  }, 450);

  function sanitizeLive(el) {
    var start = el.selectionStart, raw = el.value, clean = slugifyClient(raw);
    if (clean !== raw) { el.value = clean; var d = raw.length - clean.length; var p = Math.max(0, (start == null ? clean.length : start - d)); try { el.setSelectionRange(p, p); } catch (e) {} }
  }

  function initSubdomain() {
    subEl = $('f-subdomain'); subWrap = $('subWrap'); subStatus = $('subStatus');
    if (!subEl) return;
    subHintDefault = subStatus ? subStatus.textContent : '';
    var company = $('f-company');
    if (company) {
      company.addEventListener('input', suggestFromCompany);
      company.addEventListener('blur', function () { if (!subUserEdited) suggestFromCompany(); });
    }
    subEl.addEventListener('input', function () { subUserEdited = true; sanitizeLive(subEl); checkEditedSlug(); });
    subEl.addEventListener('blur', function () { if (state.subdomain) subEl.value = state.subdomain; }); // dọn '-' thừa về slug chuẩn
  }
  initSubdomain();

  var ERR = {
    email_invalid: 'Email chưa hợp lệ.',
    company_required: 'Vui lòng nhập tên công ty.',
    rate_limited: 'Bạn thử lại quá nhiều. Vui lòng đợi một lát.',
    mail_failed: 'Không gửi được email. Thử lại sau giây lát.',
    otp_wrong: 'Mã xác nhận không đúng. Kiểm tra lại nhé.',
    otp_expired: 'Mã đã hết hạn. Bấm "Gửi lại" để nhận mã mới.',
    too_many: 'Nhập sai mã quá nhiều lần. Vui lòng gửi lại mã.',
    request_invalid: 'Phiên đăng ký đã hết hạn. Vui lòng bắt đầu lại.',
    provision_failed: 'Tạo workspace chưa thành công. Vui lòng thử lại.',
    subdomain_required: 'Vui lòng chọn địa chỉ workspace.',
    subdomain_reserved: 'Địa chỉ này được giữ chỗ. Vui lòng chọn tên khác.',
    subdomain_taken: 'Địa chỉ này đã có người dùng. Vui lòng chọn tên khác.',
    _default: 'Có lỗi xảy ra. Vui lòng thử lại.'
  };
  function msgOf(j) { return (j && (j.message || ERR[j.error])) || ERR._default; }

  // ===== STEP 1 =====
  step1.addEventListener('submit', function (e) {
    e.preventDefault();
    clearErr($('err1'));
    var email = $('f-email').value.trim();
    var name = $('f-name').value.trim();
    var company = $('f-company').value.trim();
    if (!validEmail(email)) return showErr($('err1'), 'Email chưa đúng (vd ban@congty.com).');
    if (name.length < 2) return showErr($('err1'), 'Vui lòng nhập họ tên.');
    if (company.length < 1) return showErr($('err1'), 'Vui lòng nhập tên công ty.');

    // gate địa chỉ workspace: chặn submit khi slug đã nhập mà KHÔNG còn trống / đang kiểm tra
    var subVal = subEl ? subEl.value.trim() : '';
    if (subVal) {
      if (subChecking) return showErr($('err1'), 'Đang kiểm tra địa chỉ workspace, vui lòng đợi một giây…');
      if (!subOk) { showErr($('err1'), 'Địa chỉ workspace chưa dùng được — vui lòng chọn tên khác.'); if (subEl) subEl.focus(); return; }
      state.subdomain = state.subdomain || slugifyFinal(subVal);
    } else { state.subdomain = ''; } // bỏ trống → backend tự suy từ company

    state.email = email; state.name = name; state.company = company;
    state.province = $('f-province').value.trim();
    state.phone = $('f-phone') ? $('f-phone').value.trim() : '';

    var btn = $('btn1'); btn.disabled = true; var t = btn.textContent; btn.textContent = 'Đang gửi mã…';
    post('/register/start', buildStartBody())
      .then(function (j) {
        btn.disabled = false; btn.textContent = t;
        if (!j.ok) {
          if (/^subdomain_/.test(j.error || '')) { showErr($('err1'), msgOf(j)); if (subEl) { subEl.focus(); subOk = false; setSubWrap('bad'); } }
          else showErr($('err1'), msgOf(j));
          return;
        }
        state.request_id = j.request_id;
        $('otpEmail').textContent = email;
        showStep(2); startResendTimer(); otpInputs[0].focus();
      })
      .catch(function () { btn.disabled = false; btn.textContent = t; showErr($('err1'), ERR._default); });
  });

  function buildStartBody() {
    var b = { email: state.email, name: state.name, company: state.company, province: state.province, phone: state.phone };
    if (state.subdomain) b.subdomain = state.subdomain;
    return b;
  }

  // ===== ĐÃ CÓ WORKSPACE: tới trang đăng nhập của công ty =====
  // Nhận "ten", "ten.sapiones.com", "https://ten.sapiones.com/…". Luôn ghép vào .sapiones.com;
  // cùng quy tắc tên với provision-api (_TENANT_ID_RE). Trả '' nếu không hợp lệ.
  var NOT_WORKSPACE = ['www', 'api', 'register', 'tuyendung', 'mail', 'cdn', 'static'];
  function workspaceOf(raw) {
    var v = (raw || '').trim().toLowerCase()
      .replace(/^https?:\/\//, '').replace(/[\/?#].*$/, '')
      .replace(/\.sapiones\.com\.?$/, '');
    return /^[a-z0-9][a-z0-9-]{2,30}$/.test(v) && NOT_WORKSPACE.indexOf(v) < 0 ? v : '';
  }
  (function initLogin() {
    var toggle = $('loginToggle'), form = $('loginForm'), input = $('f-login'), err = $('loginErr'), wrap = $('loginWrap');
    if (!toggle || !form) return;
    toggle.addEventListener('click', function () {
      form.hidden = !form.hidden;
      toggle.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) { input.focus({ preventScroll: true }); form.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
    });
    function clear() { clearErr(err); wrap.classList.remove('bad'); input.removeAttribute('aria-invalid'); }
    input.addEventListener('input', clear);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      clear();
      var slug = workspaceOf(input.value);
      if (!slug) {
        showErr(err, input.value.trim()
          ? 'Địa chỉ chưa đúng. Chỉ gồm chữ không dấu, số và dấu gạch ngang, ví dụ ten-cong-ty.'
          : 'Vui lòng nhập địa chỉ workspace của công ty bạn.');
        wrap.classList.add('bad'); input.setAttribute('aria-invalid', 'true'); input.focus();
        return;
      }
      window.location.href = 'https://' + slug + '.sapiones.com/web/login';
    });
  })();

  // ===== STEP 2 =====
  var otpInputs = Array.prototype.slice.call(document.querySelectorAll('#otpRow .otp-box'));
  otpInputs.forEach(function (box, i) {
    box.addEventListener('input', function () {
      box.value = box.value.replace(/\D/g, '').slice(0, 1);
      if (box.value && i < otpInputs.length - 1) otpInputs[i + 1].focus();
    });
    box.addEventListener('keydown', function (e) { if (e.key === 'Backspace' && !box.value && i > 0) otpInputs[i - 1].focus(); });
    box.addEventListener('paste', function (e) {
      e.preventDefault();
      var d = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6).split('');
      otpInputs.forEach(function (b, k) { b.value = d[k] || ''; });
      (otpInputs[d.length] || otpInputs[5]).focus();
    });
  });
  function readCode() { return otpInputs.map(function (b) { return b.value; }).join(''); }

  step2.addEventListener('submit', function (e) {
    e.preventDefault();
    clearErr($('err2'));
    var code = readCode();
    var password = $('f-password').value;
    if (!/^\d{6}$/.test(code)) return showErr($('err2'), 'Nhập đủ 6 số mã xác nhận.');
    if (password.length < 6) return showErr($('err2'), 'Mật khẩu tối thiểu 6 ký tự.');
    state.password = password;

    var btn = $('btn2'); btn.disabled = true; var t = btn.textContent;
    // verify BLOCK ~30–60s (clone DB + tạo DNS) → báo tiến trình theo bậc để không "treo im"
    var stages = ['Đang tạo workspace… (~30–60 giây)', 'Đang dựng cơ sở dữ liệu riêng…', 'Đang cấu hình tên miền & tài khoản…', 'Sắp xong, vui lòng đừng đóng trang…'];
    var si = 0; btn.textContent = stages[0];
    var stageTimer = setInterval(function () { si = Math.min(si + 1, stages.length - 1); btn.textContent = stages[si]; }, 15000);
    function doneLoading() { clearInterval(stageTimer); btn.disabled = false; btn.textContent = t; }
    post('/register/verify', { request_id: state.request_id, code: code, password: password })
      .then(function (j) {
        doneLoading();
        if (!j.ok) return showErr($('err2'), msgOf(j));
        renderSuccess(j);
      })
      .catch(function () { doneLoading(); showErr($('err2'), ERR._default); });
  });

  $('back2').addEventListener('click', function () { showStep(1); $('f-email').focus(); });

  var resendTimer = null;
  function startResendTimer() {
    var btn = $('resendBtn'), span = $('resendT'), left = 45;
    btn.disabled = true; if (span) span.textContent = left;
    clearInterval(resendTimer);
    resendTimer = setInterval(function () {
      left--; if (span) span.textContent = left;
      if (left <= 0) { clearInterval(resendTimer); btn.disabled = false; btn.innerHTML = 'Gửi lại mã'; }
    }, 1000);
  }
  $('resendBtn').addEventListener('click', function () {
    if ($('resendBtn').disabled) return;
    clearErr($('err2'));
    post('/register/start', buildStartBody())
      .then(function (j) { if (j.ok) state.request_id = j.request_id; });
    $('resendBtn').innerHTML = 'Gửi lại sau <span id="resendT">45</span>s'; startResendTimer();
  });

  // ===== STEP 3 =====
  function renderSuccess(j) {
    var url = j.url || ('https://' + (j.tenant_id || 'workspace') + '.sapiones.com');
    $('tenantUrlText').textContent = url.replace(/^https?:\/\//, '');
    $('tenantUrl').href = url;
    $('openTenant').href = url;
    showStep(3);
    // dns_ok=false → KHÔNG auto-redirect (DNS chưa lan truyền); luôn có URL + nút "Mở workspace" thủ công.
    // Email chào mừng cũng chứa URL → lưới an toàn nếu redirect lỗi / đóng tab.
    var note = $('dnsNote');
    if (j.dns_ok === false) {
      if (note) { note.innerHTML = '⏳ Tên miền đang được tạo, vui lòng chờ 1–2 phút rồi bấm “Mở workspace”. Link cũng đã được gửi vào email của bạn.'; note.classList.remove('hidden'); }
    } else {
      if (note) { note.innerHTML = 'Nếu trang không tự mở, bấm “Mở workspace”. Link cũng đã được gửi vào email của bạn.'; note.classList.remove('hidden'); }
      setTimeout(function () { window.location.href = url; }, 9000); // chừa thời gian CF cấp SSL cho hostname mới
    }
  }
})();
