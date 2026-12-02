(async()=>{
  // Resolve the ?redirect= target to a same-origin path only. A bare
  // startsWith('/')&&!startsWith('//') check is bypassed by '/\evil.com',
  // which the URL parser normalises to '//evil.com' (protocol-relative →
  // attacker origin). Parse and compare origins instead.
  function safeRedirect(raw){
    if(!raw) return '/';
    try{ const u=new URL(raw, window.location.origin); return u.origin===window.location.origin ? u.pathname+u.search+u.hash : '/'; }
    catch{ return '/'; }
  }
  const form=document.getElementById('form');
  const title=document.getElementById('title');
  const subtitle=document.getElementById('subtitle');
  const confirmRow=document.getElementById('confirm-row');
  const errorEl=document.getElementById('error');
  const submitBtn=document.getElementById('submit-btn');
  const passwordInput=document.getElementById('password');

  // A logout that could not reach the server is still owed (app.js, doLogout).
  // The session cookie is HttpOnly, so only the server can end it: send that
  // first. While it is owed, a valid session belongs to whoever logged out,
  // not to the person now at the tablet, so the page does not forward into it.
  const LOGOUT_PENDING='mt-logout-pending';
  function logoutOwed(){try{return localStorage.getItem(LOGOUT_PENDING)==='1';}catch{return false;}}
  function logoutSettled(){try{localStorage.removeItem(LOGOUT_PENDING);}catch{}}
  async function settleLogout(){
    if(!logoutOwed()) return true;
    try{
      const r=await fetch('/api/auth/logout',{method:'POST'});
      if(!r.ok) return false;
    }catch{return false;}
    logoutSettled();
    return true;
  }

  // Already logged in?
  if(await settleLogout()){
    try{
      const me=await fetch('/api/auth/me');
      if(me.ok){const p=new URLSearchParams(window.location.search);window.location.href=safeRedirect(p.get('redirect'));return;}
    }catch{}
  }else{
    showError('The previous user could not be logged out: no connection to the server. Logging in again sends it first.');
  }

  // Setup mode?
  let setupMode=false;
  try{
    const r=await fetch('/api/auth/setup-required');
    const d=await r.json();
    if(d.setupRequired){
      setupMode=true;
      title.textContent='Create Admin Account';
      subtitle.textContent='First-time setup \u2014 create your admin user';
      confirmRow.style.display='block';
      submitBtn.textContent='Create Account';
      passwordInput.autocomplete='new-password';
      passwordInput.minLength=8;
      document.getElementById('confirm').minLength=8;
    }
  }catch{}

  function showError(msg){
    errorEl.textContent=msg;
    errorEl.style.display='block';
  }

  function resetBtn(){
    submitBtn.disabled=false;
    submitBtn.classList.remove('loading');
    submitBtn.textContent=setupMode?'Create Account':'Login';
  }

  form.addEventListener('submit',async(e)=>{
    e.preventDefault();
    errorEl.style.display='none';
    const username=document.getElementById('username').value.trim();
    const password=document.getElementById('password').value;

    if(!username||!password){showError('Please fill in all fields.');return;}

    if(setupMode){
      const confirm=document.getElementById('confirm').value;
      if(password!==confirm){showError('Passwords do not match.');return;}
      if(password.length<8){showError('Password must be at least 8 characters.');return;}
    }

    submitBtn.disabled=true;
    submitBtn.classList.add('loading');
    submitBtn.textContent=setupMode?'Creating...':'Logging in...';

    try{
      // The old session ends before a new one starts. Should that still fail,
      // the new login replaces the cookie anyway, and nothing is owed after it.
      await settleLogout();
      const endpoint=setupMode?'/api/auth/setup':'/api/auth/login';
      const r=await fetch(endpoint,{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({username,password})
      });
      const d=await r.json();
      if(!r.ok){
        showError(d.error||'Login failed');
        resetBtn();
        return;
      }
      logoutSettled();
      // Verify session was actually established before redirecting
      try{
        const verify=await fetch('/api/auth/me');
        if(!verify.ok){
          showError('Login succeeded but the session could not be established. Make sure cookies are enabled.');
          resetBtn();
          return;
        }
      }catch{
        showError('Could not verify session. Please try again.');
        resetBtn();
        return;
      }
      const rp=new URLSearchParams(window.location.search);window.location.href=safeRedirect(rp.get('redirect'));
    }catch(err){
      showError('Connection error \u2014 is the server running?');
      resetBtn();
    }
  });
})();
