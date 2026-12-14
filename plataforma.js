/*
 * plataforma.js — reemplaza la API window.claude que la app usaba dentro de claude.ai.
 *
 * Ofrece tres capacidades con la misma forma que la app ya espera:
 *   use("db")          → base de datos con API tipo Firestore (doc/collection, get/set/delete/onSnapshot)
 *   use("downloads")   → guardar archivos (PDF, Excel) con la descarga normal del navegador
 *   use("permissions") → permisos siempre concedidos (no hay panel de permisos fuera de claude.ai)
 *
 * Modos de base de datos (se elige en config.js):
 *   - "local":    los datos quedan en el navegador de cada persona (IndexedDB). Sin servidor.
 *   - "firebase": los datos quedan en Firestore y los comparte todo el equipo, con inicio de sesión
 *                 de Google y lista de correos autorizados (ver firestore.rules).
 */
(function () {
  "use strict";
  const CFG = window.APP_CONFIG || {};
  const MODO = CFG.firebase && CFG.firebase.apiKey ? "firebase" : "local";
  const clon = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

  /* ------------------------------------------------------------------ descargas */
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data], { type: tipoMime(filename) });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = filename; a.style.display = "none";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    },
  };
  function tipoMime(n) {
    const e = (n.split(".").pop() || "").toLowerCase();
    return { pdf: "application/pdf", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", json: "application/json", csv: "text/csv" }[e] || "application/octet-stream";
  }

  const permissions = {
    async state() { return "granted"; },
    async request(lista) { return Object.fromEntries((lista || []).map((k) => [k, "granted"])); },
    async manage() {},
  };

  /* ------------------------------------------------------------------ BD local (IndexedDB) */
  function crearDBLocal() {
    const NOMBRE = "estados-financieros", STORE = "docs";
    const cache = new Map();          // ruta → datos
    const oyentes = new Set();        // { tipo: "col"|"doc", ruta, fn }
    const canal = "BroadcastChannel" in window ? new BroadcastChannel(NOMBRE) : null;

    const abrir = new Promise((ok, mal) => {
      const r = indexedDB.open(NOMBRE, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => mal(r.error);
    });
    const listo = abrir.then((idb) => new Promise((ok, mal) => {
      const tx = idb.transaction(STORE, "readonly");
      const st = tx.objectStore(STORE);
      const req = st.openCursor();
      req.onsuccess = () => { const c = req.result; if (c) { cache.set(c.key, c.value); c.continue(); } else ok(); };
      req.onerror = () => mal(req.error);
    }));

    async function escribir(ruta, valor) {
      const idb = await abrir;
      await new Promise((ok, mal) => {
        const tx = idb.transaction(STORE, "readwrite");
        const st = tx.objectStore(STORE);
        if (valor === undefined) st.delete(ruta); else st.put(valor, ruta);
        tx.oncomplete = ok; tx.onerror = () => mal(tx.error); tx.onabort = () => mal(tx.error);
      });
    }

    const docSnap = (ruta) => {
      const datos = cache.get(ruta);
      return { id: ruta.split("/").pop(), ref: { path: ruta }, exists: datos !== undefined, data: () => clon(datos), get: (k) => (datos ? clon(datos[k]) : undefined) };
    };
    const colSnap = (col) => {
      const docs = [...cache.keys()].filter((k) => k.startsWith(col + "/") && !k.slice(col.length + 1).includes("/")).sort().map(docSnap);
      return { docs, size: docs.length, empty: !docs.length, forEach: (f) => docs.forEach(f) };
    };
    function notificar(ruta) {
      const col = ruta.slice(0, ruta.lastIndexOf("/"));
      for (const o of oyentes) {
        if (o.tipo === "doc" && o.ruta === ruta) o.fn(docSnap(ruta));
        if (o.tipo === "col" && o.ruta === col) o.fn(colSnap(col));
      }
    }
    if (canal) canal.onmessage = async (ev) => {
      const { ruta, valor } = ev.data || {};
      if (!ruta) return;
      if (valor === undefined) cache.delete(ruta); else cache.set(ruta, valor);
      notificar(ruta);
    };
    async function cambiar(ruta, valor) {
      await listo;
      valor = clon(valor);
      if (valor === undefined) cache.delete(ruta); else cache.set(ruta, valor);
      await escribir(ruta, valor);
      if (canal) canal.postMessage({ ruta, valor });
      notificar(ruta);
    }
    function suscribir(tipo, ruta, fn, err) {
      const o = { tipo, ruta, fn };
      listo.then(() => { oyentes.add(o); fn(tipo === "doc" ? docSnap(ruta) : colSnap(ruta)); }, (e) => err && err(e));
      return () => oyentes.delete(o);
    }
    const db = {
      doc(ruta) {
        return {
          id: ruta.split("/").pop(), path: ruta,
          get: () => listo.then(() => docSnap(ruta)),
          set: (datos, opts) => cambiar(ruta, opts && opts.merge ? { ...(cache.get(ruta) || {}), ...datos } : datos),
          update: (datos) => cambiar(ruta, { ...(cache.get(ruta) || {}), ...datos }),
          delete: () => cambiar(ruta, undefined),
          onSnapshot: (fn, err) => suscribir("doc", ruta, fn, err),
        };
      },
      collection(col) {
        return {
          doc: (id) => db.doc(col + "/" + id),
          get: () => listo.then(() => colSnap(col)),
          onSnapshot: (fn, err) => suscribir("col", col, fn, err),
        };
      },
      /* Respaldo: todo el contenido como objeto { ruta: datos } */
      async exportar() { await listo; return Object.fromEntries([...cache.entries()].map(([k, v]) => [k, clon(v)])); },
      async importar(obj, reemplazar) {
        await listo;
        if (reemplazar) for (const k of [...cache.keys()]) if (!(k in obj)) await cambiar(k, undefined);
        for (const [k, v] of Object.entries(obj)) await cambiar(k, v);
      },
    };
    return db;
  }

  /* ------------------------------------------------------------------ BD compartida (Firebase) */
  const cargarScript = (src) => new Promise((ok, mal) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => mal(new Error("No se pudo cargar " + src)); document.head.appendChild(s); });

  let promesaFirebase = null;
  function crearDBFirebase() {
    if (promesaFirebase) return promesaFirebase;
    promesaFirebase = (async () => {
      const V = CFG.firebaseVersion || "10.12.2";
      const base = `https://www.gstatic.com/firebasejs/${V}/`;
      try {
        await cargarScript(base + "firebase-app-compat.js");
        await Promise.all([cargarScript(base + "firebase-auth-compat.js"), cargarScript(base + "firebase-firestore-compat.js")]);
      } catch (err) {
        avisoFatal("No se pudo conectar con el servidor de datos. Revise su conexión a internet y recargue la página.");
        throw err;
      }
      const app = firebase.initializeApp(CFG.firebase);
      const auth = app.auth();
      const fs = app.firestore();
      try { fs.settings({ ignoreUndefinedProperties: true, merge: true }); } catch (e) { /* ya configurado */ }
      try { await fs.enablePersistence({ synchronizeTabs: true }); } catch (e) { /* sin caché sin conexión */ }
      const salir = () => auth.signOut().then(() => location.reload());
      let usuario = await esperarSesion(auth);
      // Comprobar que el correo está autorizado en las reglas antes de entregar la BD a la app.
      for (;;) {
        try { await fs.doc("config/general").get(); break; }
        catch (err) {
          if (err && err.code === "permission-denied") { await noAutorizado(usuario, auth); usuario = await esperarSesion(auth); continue; }
          break; // sin conexión u otro error: la app mostrará su propio aviso
        }
      }
      const acceso = await rolDe(fs, usuario);
      ponerUsuario(usuario, salir, envolverFirestore(fs), acceso, fs);
      return fs;
    })();
    return promesaFirebase;
  }

  /* Colecciones que usa la app (para respaldar y restaurar en modo compartido). */
  const COLECCIONES = ["config", "meses", "impuestos", "terceros", "declaraciones", "conciliaciones", "concLibro", "concBanco", "concPasarela", "proveedores", "provAcuerdos", "verifDian", "verifDianMarcas", "auxiliar", "auxiliarPartes", "anuales", "anualesPartes", "renta", "rentaPdf", "requerimientos", "requerimientosPdf", "requerimientosAdj", "requerimientosAdjPartes", "firmas"];
  function envolverFirestore(fs) {
    return {
      async exportar() {
        const out = {};
        for (const c of COLECCIONES) {
          const snap = await fs.collection(c).get();
          snap.forEach((d) => { out[c + "/" + d.id] = d.data(); });
        }
        return out;
      },
      async importar(obj, reemplazar) {
        if (reemplazar) {
          for (const c of COLECCIONES) {
            const snap = await fs.collection(c).get();
            for (const d of snap.docs) if (!((c + "/" + d.id) in obj)) await d.ref.delete();
          }
        }
        for (const [ruta, datos] of Object.entries(obj)) await fs.doc(ruta).set(datos);
      },
    };
  }

  function avisoFatal(texto) {
    alCargar(() => {
      estilos(); quitarPortada();
      const d = document.createElement("div");
      d.id = "pf-portada"; d.className = "pf-portada";
      d.innerHTML = `<div class="pf-caja"><h2>Sin conexión</h2><p>${escapar(texto)}</p><button class="pf-btn" type="button">Recargar</button></div>`;
      d.querySelector("button").onclick = () => location.reload();
      document.body.appendChild(d);
    });
  }

  function noAutorizado(usuario, auth) {
    return new Promise((ok) => {
      alCargar(() => {
        estilos();
        quitarPortada();
        const d = document.createElement("div");
        d.id = "pf-portada"; d.className = "pf-portada";
        d.innerHTML = `<div class="pf-caja"><h2>Acceso no autorizado</h2><p>La cuenta <b>${escapar(usuario.email || "")}</b> no tiene permiso para ver esta información. Pida al administrador que la agregue, o entre con otra cuenta.</p><button class="pf-btn" type="button">Usar otra cuenta</button></div>`;
        d.querySelector("button").onclick = async () => { await auth.signOut(); d.remove(); ok(); };
        document.body.appendChild(d);
      });
    });
  }

  function esperarSesion(auth) {
    return new Promise((ok) => {
      const parar = auth.onAuthStateChanged((u) => {
        if (u) { quitarPortada(); parar(); ok(u); }
        else mostrarPortada(auth);
      });
    });
  }

  /* ------------------------------------------------------------------ interfaz mínima del adaptador */
  const CSS = `
  .pf-portada{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(11,19,34,.72);font:15px/1.5 "Source Sans 3","Segoe UI",system-ui,sans-serif}
  .pf-caja{background:#fff;color:#15233f;border-radius:10px;padding:28px 26px;max-width:380px;width:calc(100% - 32px);text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.3)}
  .pf-caja h2{margin:0 0 6px;font:700 18px/1.3 Montserrat,"Segoe UI",sans-serif;color:#20386e}
  .pf-caja p{margin:0 0 16px;color:#56637a}
  .pf-btn{border:1px solid #20386e;background:#20386e;color:#fff;border-radius:6px;padding:9px 16px;cursor:pointer;font:inherit;font-weight:600}
  .pf-btn.sec{background:#fff;color:#20386e}
  .pf-err{color:#b42318;font-size:13px;margin-top:10px}
  .pf-chip{position:fixed;right:12px;bottom:12px;z-index:50;display:flex;gap:6px;align-items:center;background:#fff;color:#15233f;border:1px solid #dbe3ec;border-radius:99px;padding:4px 6px 4px 12px;font:12.5px "Source Sans 3","Segoe UI",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.08)}
  .pf-chip button{border:0;background:#e4f4f8;color:#20386e;border-radius:99px;padding:3px 10px;cursor:pointer;font:inherit;font-weight:600}
  .pf-ancha{max-width:720px;text-align:left;max-height:calc(100vh - 40px);overflow:auto}
  .pf-form{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 6px}
  .pf-form input,.pf-form select,.pf-tabla select{border:1px solid #c9d3df;border-radius:6px;padding:8px 10px;font:inherit;color:#15233f;background:#fff}
  .pf-form input[name=correo]{flex:2 1 220px}.pf-form input[name=nombre]{flex:1 1 150px}
  .pf-tabla{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}
  .pf-tabla th{text-align:left;font-size:12px;letter-spacing:.04em;text-transform:uppercase;color:#56637a;border-bottom:2px solid #20386e;padding:6px}
  .pf-tabla td{border-bottom:1px solid #e6ebf1;padding:6px;vertical-align:middle}
  .pf-tabla .pf-vacio{color:#56637a;text-align:center;padding:14px}
  .pf-mini{padding:4px 10px;font-size:13px}
  .pf-nota{font-size:13px}
  @media print{.pf-chip,.pf-portada{display:none!important}}`;
  function estilos() { if (document.getElementById("pf-css")) return; const s = document.createElement("style"); s.id = "pf-css"; s.textContent = CSS; document.head.appendChild(s); }
  const alCargar = (f) => (document.body ? f() : document.addEventListener("DOMContentLoaded", f));

  function mostrarPortada(auth) {
    alCargar(() => {
      estilos();
      if (document.getElementById("pf-portada")) return;
      const d = document.createElement("div");
      d.id = "pf-portada"; d.className = "pf-portada";
      d.innerHTML = `<div class="pf-caja"><h2>${CFG.titulo || "Estados Financieros"}</h2><p>Inicie sesión con su cuenta de Google autorizada para ver y trabajar con la información compartida.</p><button class="pf-btn" type="button">Iniciar sesión con Google</button><div class="pf-err" hidden></div></div>`;
      d.querySelector("button").onclick = async () => {
        const e = d.querySelector(".pf-err"); e.hidden = true;
        try { await auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()); }
        catch (err) { e.textContent = "No se pudo iniciar sesión: " + (err.message || err.code); e.hidden = false; }
      };
      document.body.appendChild(d);
    });
  }
  function quitarPortada() { const d = document.getElementById("pf-portada"); if (d) d.remove(); }

  function ponerUsuario(u, salir, db, acceso, fs) {
    const extra = acceso.admin ? "" : acceso.rol === "consulta" ? " · solo consulta" : "";
    ponerChip(`<span title="Datos compartidos en la nube">☁ ${escapar(u.email || u.displayName || "Usuario")}${extra}</span>`, db, "en la nube (lo verá todo el equipo)", salir, acceso.admin ? () => panelAccesos(fs, u) : null);
  }

  /* ------------------------------------------------------------------ accesos por correo */
  const ADMINS = (CFG.administradores || []).map((c) => String(c).trim().toLowerCase());
  const esAdmin = (u) => ADMINS.includes(String(u.email || "").toLowerCase());
  const ROLES = { editor: "Ve y edita", consulta: "Solo consulta" };

  async function rolDe(fs, u) {
    const correo = String(u.email || "").toLowerCase();
    if (esAdmin(u)) {
      // Primera vez: registra a quienes ya tenían acceso con la lista fija anterior.
      try {
        const snap = await fs.collection("accesos").get();
        if (snap.empty) for (const x of CFG.accesosIniciales || []) {
          const c = String(x.correo || "").trim().toLowerCase();
          if (c && !ADMINS.includes(c)) await fs.doc("accesos/" + c).set({ correo: c, nombre: x.nombre || "", rol: x.rol === "consulta" ? "consulta" : "editor", agregadoPor: correo, fecha: new Date().toISOString() });
        }
      } catch (e) { /* sin conexión: se intenta en la próxima entrada */ }
      return { admin: true, rol: "admin" };
    }
    try { const d = await fs.doc("accesos/" + correo).get(); return { admin: false, rol: (d.exists && d.data().rol) || "editor" }; }
    catch (e) { return { admin: false, rol: "editor" }; }
  }

  function panelAccesos(fs, u) {
    estilos();
    if (document.getElementById("pf-accesos")) return;
    const d = document.createElement("div");
    d.id = "pf-accesos"; d.className = "pf-portada";
    d.innerHTML = `<div class="pf-caja pf-ancha">
      <h2>Accesos a la app</h2>
      <p>Las personas entran con su cuenta de Google usando este mismo enlace. Solo pueden entrar los correos de esta lista.</p>
      <form class="pf-form">
        <input type="email" name="correo" placeholder="correo@gmail.com" required autocomplete="off">
        <input type="text" name="nombre" placeholder="Nombre (opcional)" autocomplete="off">
        <select name="rol"><option value="editor">Ve y edita</option><option value="consulta">Solo consulta</option></select>
        <button class="pf-btn" type="submit">Autorizar</button>
      </form>
      <div class="pf-err" hidden></div>
      <table class="pf-tabla"><thead><tr><th>Correo</th><th>Nombre</th><th>Permiso</th><th></th></tr></thead><tbody></tbody></table>
      <p class="pf-nota">Los administradores (${ADMINS.map(escapar).join(", ")}) siempre tienen acceso completo. Los cambios aplican de inmediato; a quien se le quita el acceso deja de ver la información al recargar.</p>
      <button class="pf-btn sec" type="button" data-a="cerrar">Cerrar</button>
    </div>`;
    const err = d.querySelector(".pf-err"), tbody = d.querySelector("tbody");
    const mostrarError = (t) => { err.textContent = t; err.hidden = !t; };
    const fallo = (e) => mostrarError("No se pudo guardar: " + (e && e.code === "permission-denied" ? "su cuenta no tiene permiso de administrador en las reglas de Firebase." : (e.message || e.code || e)));
    const parar = fs.collection("accesos").onSnapshot((snap) => {
      const xs = snap.docs.map((x) => ({ id: x.id, ...x.data() })).sort((a, b) => a.id.localeCompare(b.id));
      tbody.innerHTML = xs.length ? xs.map((x) => `<tr><td>${escapar(x.id)}</td><td>${escapar(x.nombre || "")}</td>
        <td><select data-rol="${escapar(x.id)}">${Object.entries(ROLES).map(([k, t]) => `<option value="${k}"${(x.rol || "editor") === k ? " selected" : ""}>${t}</option>`).join("")}</select></td>
        <td><button class="pf-btn sec pf-mini" type="button" data-quitar="${escapar(x.id)}">Quitar</button></td></tr>`).join("")
        : `<tr><td colspan="4" class="pf-vacio">Todavía no hay personas autorizadas además de los administradores.</td></tr>`;
    }, (e) => mostrarError("No se pudo leer la lista: " + (e.message || e.code)));
    const cerrar = () => { parar(); d.remove(); };
    d.querySelector('[data-a="cerrar"]').onclick = cerrar;
    d.addEventListener("click", (ev) => { if (ev.target === d) cerrar(); });
    d.querySelector("form").onsubmit = async (ev) => {
      ev.preventDefault(); mostrarError("");
      const f = ev.target, correo = f.correo.value.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(correo)) return mostrarError("Escriba un correo válido.");
      if (ADMINS.includes(correo)) return mostrarError("Ese correo es administrador y ya tiene acceso.");
      try {
        await fs.doc("accesos/" + correo).set({ correo, nombre: f.nombre.value.trim(), rol: f.rol.value, agregadoPor: String(u.email || "").toLowerCase(), fecha: new Date().toISOString() });
        f.reset(); f.correo.focus();
      } catch (e) { fallo(e); }
    };
    tbody.addEventListener("change", async (ev) => {
      const id = ev.target.dataset.rol; if (!id) return;
      try { await fs.doc("accesos/" + id).set({ rol: ev.target.value }, { merge: true }); } catch (e) { fallo(e); }
    });
    tbody.addEventListener("click", async (ev) => {
      const id = ev.target.dataset.quitar; if (!id) return;
      if (!confirm(`¿Quitar el acceso de ${id}?`)) return;
      try { await fs.doc("accesos/" + id).delete(); } catch (e) { fallo(e); }
    });
    document.body.appendChild(d);
    d.querySelector('input[name="correo"]').focus();
  }
  function ponerRespaldoLocal(db) {
    ponerChip(`<span title="Los datos se guardan solo en este navegador">Datos en este equipo</span>`, db, "en este equipo", null);
  }

  /* Chip inferior: estado + Respaldar / Restaurar (+ Salir en modo compartido). */
  function ponerChip(etiqueta, db, donde, salir, accesos) {
    alCargar(() => {
      estilos();
      const c = document.createElement("div"); c.className = "pf-chip";
      c.innerHTML = `${etiqueta}<button type="button" data-a="exp">Respaldar</button><button type="button" data-a="imp">Restaurar</button>${accesos ? '<button type="button" data-a="accesos">Accesos</button>' : ""}${salir ? '<button type="button" data-a="salir">Salir</button>' : ""}<input type="file" accept=".json,application/json" hidden>`;
      const inp = c.querySelector("input");
      const bExp = c.querySelector('[data-a="exp"]');
      bExp.onclick = async () => {
        const t = bExp.textContent; bExp.disabled = true; bExp.textContent = "Preparando…";
        try {
          const datos = await db.exportar();
          const f = new Date().toISOString().slice(0, 10);
          await downloads.save({ filename: `respaldo-estados-financieros-${f}.json`, data: JSON.stringify({ app: "estados-financieros", version: 1, fecha: new Date().toISOString(), datos }) });
        } catch (err) { alert("No se pudo generar el respaldo: " + (err.message || err)); }
        finally { bExp.disabled = false; bExp.textContent = t; }
      };
      c.querySelector('[data-a="imp"]').onclick = () => inp.click();
      if (salir) c.querySelector('[data-a="salir"]').onclick = salir;
      if (accesos) c.querySelector('[data-a="accesos"]').onclick = accesos;
      inp.onchange = async () => {
        const f = inp.files[0]; inp.value = ""; if (!f) return;
        try {
          const j = JSON.parse(await f.text());
          const datos = j && j.datos ? j.datos : j;
          if (!datos || typeof datos !== "object") throw new Error("archivo sin datos");
          const n = Object.keys(datos).length;
          if (!confirm(`El respaldo trae ${n} registros y se guardará ${donde}.\n\n¿Continuar?`)) return;
          const reemplazar = confirm(`¿Borrar primero lo que ya existe ${donde}?\n\nAceptar: reemplazar todo por el respaldo.\nCancelar: combinar (el respaldo sobrescribe solo los meses y registros que trae).`);
          await db.importar(datos, reemplazar);
          alert("Respaldo restaurado.");
        } catch (err) { alert("No se pudo restaurar el respaldo: " + (err.message || err)); }
      };
      document.body.appendChild(c);
    });
  }
  const escapar = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  /* ------------------------------------------------------------------ API pública */
  let dbLocal = null;
  window.claude = {
    plataforma: MODO,
    async use(nombre) {
      if (nombre === "downloads") return downloads;
      if (nombre === "permissions") return permissions;
      if (nombre === "db") {
        if (MODO === "firebase") return crearDBFirebase();
        if (!dbLocal) { dbLocal = crearDBLocal(); ponerRespaldoLocal(dbLocal); }
        return dbLocal;
      }
      const e = new Error(`Capacidad no disponible: ${nombre}`); e.code = "unavailable"; throw e;
    },
  };
})();
