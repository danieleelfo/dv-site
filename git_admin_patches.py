"""Git Admin: patch list, one-time preview and explicit execution. Never pushes."""
import hashlib, os, re, secrets, shutil, time
from datetime import datetime
from typing import Callable
from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel
from git_admin import (OUTPUT_MAX_CHARS, _audit, _branch, _cap, _flag, _head,
 _is_conflict, _is_sensitive, _is_staged, _lock, _phrase, _porcelain,
 _repo_path, _run, _scrub, _short, _tail, _try)

PATCH_ACTIONS=("apply_patch",); PATCH_PREVIEW_TTL=300
MAX_PATCH_BYTES=5*1024*1024; MAX_LIST=50; APPLIED_SUBDIR="applied"
_NAME_RE=re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,118}\.patch$")
_BLOCKED_RE=re.compile(r"(^|/)(\.git(/|$)|users\.json$)",re.I)
_CODE_WARN_RE=re.compile(r"^(gateway\.py|git_admin[A-Za-z_]*\.py)$")
_PATCH_PREVIEWS:dict[str,dict]={}

def _patch_dir()->str:
 raw=os.environ.get("GIT_ADMIN_PATCH_DIR") or os.environ.get("INCOMING_PATH") or os.path.expanduser("~/Desktop/Danny/airflow/incoming_files")
 path=os.path.realpath(os.path.expanduser(raw))
 if not os.path.isdir(path): raise HTTPException(status_code=400,detail="Cartella delle patch non trovata sul server. Imposta GIT_ADMIN_PATCH_DIR (o INCOMING_PATH) in gateway.env.")
 return path

def _resolve(name:str|None)->str:
 name=(name or "").strip()
 if not _NAME_RE.fullmatch(name) or ".." in name: raise HTTPException(status_code=400,detail="Nome patch non valido.")
 base=_patch_dir(); path=os.path.realpath(os.path.join(base,name))
 if os.path.dirname(path)!=base or not os.path.isfile(path): raise HTTPException(status_code=404,detail=f"Patch non trovata: {name}")
 size=os.path.getsize(path)
 if size==0: raise HTTPException(status_code=400,detail="La patch e' vuota.")
 if size>MAX_PATCH_BYTES: raise HTTPException(status_code=400,detail="La patch supera il limite di 5 MB.")
 return path

def _read_info(path:str)->dict:
 with open(path,"rb") as f: data=f.read(MAX_PATCH_BYTES+1)
 if len(data)>MAX_PATCH_BYTES: raise HTTPException(status_code=400,detail="La patch supera il limite di 5 MB.")
 content=data.decode("utf-8","replace"); commits=len(re.findall(r"^From [0-9a-f]{40} ",content,re.M))
 m=re.search(r"^Subject: (?:\[PATCH[^\]]*\]\s*)?(.+)$",content,re.M)
 return {"sha":hashlib.sha256(data).hexdigest(),"commits":commits,"subject":m.group(1).strip()[:160] if m else "","mode":"am" if commits else "apply"}

async def _numstat(path:str,patch_file:str)->tuple[dict|None,str]:
 rc,out,err=await _run(path,"apply","--numstat","-z",patch_file,timeout=30)
 if rc: return None,_tail(err or out)
 files={}
 for item in out.split("\0"):
  p=item.split("\t",2)
  if len(p)==3:
   a,d,name=p; cur=files.setdefault(name,[0,0]); cur[0]+=int(a) if a.isdigit() else 0; cur[1]+=int(d) if d.isdigit() else 0
 return files,""

async def _in_progress(path:str)->list[str]:
 gd=await _try(path,"rev-parse","--git-dir") or ".git"
 if not os.path.isabs(gd): gd=os.path.join(path,gd)
 return [n for n in ("rebase-apply","rebase-merge","MERGE_HEAD","CHERRY_PICK_HEAD") if os.path.exists(os.path.join(gd,n))]

async def _fingerprint(path:str,patch_sha:str,name:str)->str:
 head=await _head(path) or ""; status="|".join(f"{e['xy']}:{e['path']}" for e in await _porcelain(path))
 rc,diff,_=await _run(path,"diff","--binary","HEAD",timeout=30)
 if rc: raise HTTPException(status_code=409,detail="Impossibile verificare il fingerprint del repository.")
 raw=f"{head}#{status}#{hashlib.sha256(diff.encode()).hexdigest()}#{patch_sha}#{name}"
 return hashlib.sha256(raw.encode()).hexdigest()

def _first_lines(value:str,n:int=4)->str:
 lines=[x for x in _scrub((value or "").strip()).splitlines() if x.strip()]
 return " | ".join(lines[:n])[:500]

def _kid()->str:
 return "Applica una patch gia' pronta. Se contiene commit, il commit resta con il suo messaggio. Non parte niente verso GitHub: il push resta separato."

async def _build_patch_preview(project:str,path:str,name:str)->dict:
 patch=_resolve(name); info=_read_info(patch); reasons=[]; warnings=[]
 entries=await _porcelain(path); branch=await _branch(path)
 stats,err=await _numstat(path,patch)
 if stats is None: reasons.append("La patch non e' leggibile come diff: "+(err or "formato non valido.")); stats={}
 files=[{"path":p,"status":f"+{a} −{d}"} for p,(a,d) in sorted(stats.items())]
 busy=await _in_progress(path)
 if busy: reasons.append("C'e' un'operazione git in corso ("+", ".join(busy)+"): risolvila prima.")
 conflicts=[e["path"] for e in entries if _is_conflict(e["xy"])]
 if conflicts: reasons.append("Conflitti non risolti: "+", ".join(conflicts[:10]))
 blocked=sorted(p for p in stats if _BLOCKED_RE.search(p) or _is_sensitive(p))
 if blocked: reasons.append("La patch tocca file protetti: "+", ".join(blocked[:10]))
 if info["mode"]=="am":
  if not branch: reasons.append("HEAD e' detached: passa a un branch prima di applicare.")
  if any(_is_staged(e["xy"]) for e in entries): reasons.append("Ci sono modifiche in stage: committale o annullale prima.")
  if not await _try(path,"config","--get","user.email") or not await _try(path,"config","--get","user.name"): reasons.append("Manca user.name / user.email nella config git del repo.")
 overlap=sorted({e["path"] for e in entries}&set(stats))
 if overlap: reasons.append("Hai modifiche locali sugli stessi file della patch: "+", ".join(overlap[:10]))
 elif entries: warnings.append(f"{len(entries)} file locali modificati, ma nessuno e' toccato dalla patch.")
 if not reasons:
  rc,out,error=await _run(path,"apply","--check",patch,timeout=30)
  if rc: reasons.append("La patch non si applica pulita: "+(_first_lines(error or out) or "controllo fallito.")+" Probabile versione diversa del repo.")
 code=sorted(p for p in stats if _CODE_WARN_RE.match(p))
 if code: warnings.append("Modifica codice gateway/Git Admin ("+", ".join(code)+"): riavvia il gateway dopo l'apply.")
 warnings.append("Viene creato un branch backup/pre-patch-<data> su HEAD. Il push non viene mai eseguito.")
 if info["mode"]=="apply": warnings.append("Diff semplice: le modifiche finiscono nel working tree e vanno committate.")
 rc,stat,_=await _run(path,"apply","--stat",patch,timeout=30); output=stat if rc==0 else ""
 added=sum(v[0] for v in stats.values()); deleted=sum(v[1] for v in stats.values())
 kind=f"{info['commits']} commit" if info["mode"]=="am" else "diff semplice"
 summary=f"{name} · {kind} · {len(stats)} file (+{added} −{deleted})"+(f" su {branch}" if branch else "")+(f" · «{info['subject']}»" if info["subject"] else "")
 phrase=_phrase("apply_patch",project); safe=not reasons
 return {"_internal":{"fingerprint":await _fingerprint(path,info["sha"],name),"patch_name":name,"patch_sha":info["sha"],"mode":info["mode"],"phrase":phrase,"safe":safe,"block_reason":" ".join(reasons) or None},
 "public":{"project":project,"action":"apply_patch","target":name,"summary":summary,"child_explainer":_kid(),"warnings":warnings,"files":files[:500],"output":_cap(output,OUTPUT_MAX_CHARS),"safe":safe,"block_reason":" ".join(reasons) or None,"confirmation_phrase":phrase,"expires_in":PATCH_PREVIEW_TTL}}

def _archive(patch:str)->str|None:
 try:
  base=os.path.dirname(patch); dest=os.path.join(base,APPLIED_SUBDIR); os.makedirs(dest,exist_ok=True)
  target=os.path.join(dest,datetime.now().strftime("%Y%m%d-%H%M%S")+"_"+os.path.basename(patch)); shutil.move(patch,target)
  return os.path.relpath(target,base)
 except OSError: return None

async def _exec_apply(path:str,patch:str,mode:str)->str:
 backup="backup/pre-patch-"+datetime.now().strftime("%Y%m%d-%H%M%S")
 rc,out,err=await _run(path,"branch",backup,"HEAD")
 if rc: raise HTTPException(status_code=409,detail="Impossibile creare il branch di backup: "+(_tail(err or out) or "errore git."))
 if mode=="am":
  rc,out,err=await _run(path,"am","--quiet",patch,timeout=120)
  if rc:
   await _run(path,"am","--abort",timeout=30)
   raise HTTPException(status_code=409,detail="git am non riuscito, repo ripristinato. "+(_tail(err or out) or ""))
  count=await _try(path,"rev-list","--count",f"{backup}..HEAD"); what=f"{count} commit applicati" if count else "commit applicati"
 else:
  rc,out,err=await _run(path,"apply",patch,timeout=60)
  if rc: raise HTTPException(status_code=409,detail="git apply non riuscito. "+(_tail(err or out) or ""))
  what="modifiche applicate al working tree (da committare)"
 archived=_archive(patch)
 return f"Patch applicata: {what}. HEAD: {_short(await _head(path))}\\nbackup: {backup} · "+(f"patch archiviata in {archived}" if archived else "patch NON spostata (controlla i permessi)")+"\\nIl push e' un passo separato."

class PatchPreviewRequest(BaseModel):
 project:str; action:str; target:str
class PatchExecuteRequest(BaseModel):
 project:str; action:str; target:str; confirmation_phrase:str; preview_id:str

def _gc()->None:
 now=time.time()
 for k in [k for k,v in _PATCH_PREVIEWS.items() if v["expires"]<now]: _PATCH_PREVIEWS.pop(k,None)

def build_git_admin_patches_router(verify_admin_token:Callable[[str|None],str])->APIRouter:
 router=APIRouter(prefix="/api/git/admin",tags=["git-admin"])
 @router.get("/patches")
 async def list_patches(project:str,authorization:str|None=Header(None)):
  verify_admin_token(authorization); path=_repo_path(project); base=_patch_dir()
  names=[n for n in os.listdir(base) if _NAME_RE.fullmatch(n) and os.path.isfile(os.path.join(base,n))]
  names.sort(key=lambda n:os.path.getmtime(os.path.join(base,n)),reverse=True); items=[]
  for n in names[:MAX_LIST]:
   p=os.path.join(base,n); item={"name":n,"size":os.path.getsize(p),"modified":datetime.fromtimestamp(os.path.getmtime(p)).isoformat(timespec="seconds")}
   try:
    if os.path.realpath(p)!=p or item["size"]>MAX_PATCH_BYTES or item["size"]==0: raise ValueError("file non valido")
    info=_read_info(p); stats,error=await _numstat(path,p)
    item.update(commits=info["commits"],subject=info["subject"],mode=info["mode"],files=len(stats) if stats is not None else None,added=sum(v[0] for v in stats.values()) if stats else 0,removed=sum(v[1] for v in stats.values()) if stats else 0,error=None if stats is not None else (error or "diff non leggibile"))
   except (OSError,ValueError,HTTPException) as exc: item["error"]=str(getattr(exc,"detail",exc))
   items.append(item)
  applied=os.path.join(base,APPLIED_SUBDIR)
  return {"dir_name":os.path.basename(base),"patches":items,"truncated":len(names)>MAX_LIST,"applied_count":len(os.listdir(applied)) if os.path.isdir(applied) else 0}
 @router.post("/patch-preview")
 async def patch_preview(req:PatchPreviewRequest,authorization:str|None=Header(None)):
  email=verify_admin_token(authorization)
  if req.action not in PATCH_ACTIONS: raise HTTPException(status_code=400,detail=f"Azione non valida: {req.action}")
  async with _lock(req.project): built=await _build_patch_preview(req.project,_repo_path(req.project),req.target)
  _gc(); pid=secrets.token_urlsafe(24)
  _PATCH_PREVIEWS[pid]={"email":email,"project":req.project,"action":req.action,"expires":time.time()+PATCH_PREVIEW_TTL,**built["_internal"]}
  _audit(email,req.project,req.action,True,f"patch-preview {req.target} safe={built['_internal']['safe']}")
  return built["public"]|{"preview_id":pid}
 @router.post("/patch-execute")
 async def patch_execute(req:PatchExecuteRequest,authorization:str|None=Header(None)):
  email=verify_admin_token(authorization)
  if req.action not in PATCH_ACTIONS: raise HTTPException(status_code=400,detail=f"Azione non valida: {req.action}")
  if not _flag("GIT_ADMIN_ALLOW_WRITE"): raise HTTPException(status_code=403,detail="Esecuzione disabilitata: imposta GIT_ADMIN_ALLOW_WRITE=1 in gateway.env.")
  async with _lock(req.project):
   _gc(); pv=_PATCH_PREVIEWS.get(req.preview_id)
   if not pv: raise HTTPException(status_code=409,detail="Anteprima scaduta o inesistente: rigenerala.")
   if (pv["email"],pv["project"],pv["action"])!=(email,req.project,req.action): raise HTTPException(status_code=409,detail="L'anteprima non corrisponde a questa richiesta.")
   if pv["patch_name"]!=req.target.strip(): raise HTTPException(status_code=409,detail="L'anteprima non corrisponde a questa patch.")
   if not pv["safe"]: raise HTTPException(status_code=409,detail=pv["block_reason"] or "Operazione bloccata.")
   if not secrets.compare_digest(req.confirmation_phrase.strip(),pv["phrase"]): raise HTTPException(status_code=400,detail=f"Frase di conferma errata: scrivi {pv['phrase']}")
   patch=_resolve(pv["patch_name"])
   if _read_info(patch)["sha"]!=pv["patch_sha"]: raise HTTPException(status_code=409,detail="La patch e' cambiata dopo l'anteprima: rigenerala.")
   if await _fingerprint(_repo_path(req.project),pv["patch_sha"],pv["patch_name"])!=pv["fingerprint"]: raise HTTPException(status_code=409,detail="Il repository e' cambiato dopo l'anteprima: rigenerala.")
   _PATCH_PREVIEWS.pop(req.preview_id,None)
   try: message=await _exec_apply(_repo_path(req.project),patch,pv["mode"])
   except HTTPException as exc:
    _audit(email,req.project,req.action,False,f"{pv['patch_name']}: {exc.detail}"); raise
  _audit(email,req.project,req.action,True,f"{pv['patch_name']}: {message}")
  return {"ok":True,"message":message}
 return router
