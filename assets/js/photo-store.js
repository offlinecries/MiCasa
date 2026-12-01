/*
 * photo-store.js — dónde viven las fotos de "Dejá tu foto" (y, con otra
 * colección, las caras de "Armá tu cara").
 *
 * Storage compartido entre TODOS los visitantes, vía Firebase Firestore.
 * Antes este proyecto usaba Supabase, pero un proyecto gratis de Supabase
 * se pausa (y eventualmente se BORRA) si nadie lo usa por un tiempo — ya
 * nos pasó una vez. Firestore, en su plan gratis ("Spark"), no se pausa
 * ni se borra por inactividad: por eso el cambio.
 *
 * Las imágenes se guardan directamente adentro del documento de Firestore
 * (como texto "data:image/..."), NO en Firebase Storage — Storage pide
 * una cuenta de facturación (tarjeta) incluso para no gastar nada, y
 * Firestore solo no. Firestore permite hasta ~1MB por documento; las
 * fotos de este sitio son chicas (se capturan a 240x180), así que entran
 * sin problema. Por las dudas, si alguna imagen diera grande (ver
 * "armá tu cara", que compone una más grande), shrinkDataUrlIfNeeded()
 * la reduce en un <canvas> antes de guardar en vez de fallar.
 *
 * Este archivo es público (se sirve tal cual a cualquiera, sin build),
 * así que estas credenciales son necesariamente visibles en el navegador
 * de cualquiera — es el equivalente a la "anon key" que tenía Supabase.
 * La protección real la dan las Rules de Firestore (ver supabase/setup.sql
 * → ahora firebase/firestore.rules), no el secreto de esta config.
 *
 * PASOS EN FIREBASE (una sola vez, antes de completar FIREBASE_CONFIG):
 *   1. Crear un proyecto gratis en https://console.firebase.google.com
 *      (plan "Spark", sin tarjeta).
 *   2. Menú izquierdo → Build → Firestore Database → "Create database"
 *      → modo "production" (las Rules de abajo son las que de verdad
 *      protegen los datos, no importa el modo inicial) → elegir una
 *      región (cualquiera cercana).
 *   3. Pestaña "Rules" de Firestore → pegar el contenido de
 *      firebase/firestore.rules de este repo → Publish.
 *   4. Ícono de engranaje (arriba izq.) → Project settings → solapa
 *      "General" → sección "Your apps" → ícono "</>" (Web) → registrar
 *      una app (no hace falta Firebase Hosting) → copiar el objeto
 *      "firebaseConfig" que te muestra y pegarlo en FIREBASE_CONFIG
 *      de acá abajo (apiKey, authDomain, projectId, etc.).
 *
 * Mientras FIREBASE_CONFIG esté vacío, cada PhotoStore sigue funcionando
 * con localStorage (privado de este navegador, una clave propia por
 * colección) para que la función se pueda probar, y la página lo avisa
 * honestamente. En ese modo local, updatePosition() guarda en
 * localStorage no más, y subscribePositions() no hace nada (no hay con
 * quién sincronizar).
 */
var FIREBASE_CONFIG = {
  apiKey: 'AIzaSyD_h54thm2lCojESCGjjnUATUlpUYyLi_0',
  authDomain: 'mi-casa-naza.firebaseapp.com',
  projectId: 'mi-casa-naza',
  storageBucket: 'mi-casa-naza.firebasestorage.app',
  messagingSenderId: '137528801971',
  appId: '1:137528801971:web:390852c16cf6dfe91a8ec6'
};

var firebaseReady = !!(window.firebase && FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);
if (firebaseReady) {
  firebase.initializeApp(FIREBASE_CONFIG);
}

// Firestore permite ~1MiB por documento (imagen en base64 + el resto de
// los campos) — 700KB de imagen original deja un margen cómodo. Casi
// ninguna foto de este sitio se acerca a este número; esto es solo red
// de seguridad para no romper el guardado si alguna vez pasara.
var MAX_IMAGE_BYTES = 700000;

function dataUrlByteLength(dataURL) {
  var b64 = dataURL.slice(dataURL.indexOf(',') + 1);
  var padding = /==$/.test(b64) ? 2 : (/=$/.test(b64) ? 1 : 0);
  return Math.floor(b64.length * 3 / 4) - padding;
}

// si la imagen pesa más de lo que entra cómodo en un documento, se
// redibuja más chica en un <canvas> — nunca se guarda directo algo que
// pueda hacer fallar el write
function shrinkDataUrlIfNeeded(dataURL, mime) {
  if (dataUrlByteLength(dataURL) <= MAX_IMAGE_BYTES) return Promise.resolve(dataURL);
  return new Promise(function (resolve) {
    var img = new Image();
    img.onload = function () {
      var scale = Math.sqrt(MAX_IMAGE_BYTES / dataUrlByteLength(dataURL)) * 0.92;
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL(mime, 0.85));
    };
    // si por lo que sea no se puede reducir, se intenta guardar la
    // original igual antes que perder la foto
    img.onerror = function () { resolve(dataURL); };
    img.src = dataURL;
  });
}

// createPhotoStore(folder, collectionName, localKey) — una "colección"
// completa (dejá tu foto, armá tu cara, o cualquier otra futura) es una
// colección de Firestore propia, con la misma forma de guardar/listar/
// mover/sincronizar. La colección elegida tiene que tener sus Rules
// puestas (ver firebase/firestore.rules) para que el modo remoto
// funcione; si no, cada colección cae sola a su propio localStorage.
// "folder" ya no selecciona un bucket (no hay Storage) — queda solo
// como parte del prefijo del nombre de archivo, por si alguna vez se
// vuelve a necesitar.
function createPhotoStore(folder, collectionName, localKey) {
  var remoteEnabled = firebaseReady;
  var db = remoteEnabled ? firebase.firestore() : null;

  function localList() {
    try {
      return JSON.parse(localStorage.getItem(localKey) || '[]');
    } catch (e) {
      return [];
    }
  }

  function localSave(photo) {
    var list = localList();
    list.unshift(photo); // más reciente primero, igual que el modo remoto
    try {
      localStorage.setItem(localKey, JSON.stringify(list));
    } catch (e) { /* localStorage lleno o bloqueado: la foto solo queda en memoria de esta sesión */ }
    return Promise.resolve(photo);
  }

  // nombre para MOSTRAR: solo letras (de cualquier idioma), números,
  // espacios, guiones y guion bajo — nada que pueda romper HTML o rutas
  function sanitizeDisplayName(raw) {
    var n = (raw || '').normalize('NFC').replace(/[^\p{L}\p{N} _-]/gu, '').trim();
    if (!n) n = 'img_' + Math.floor(Math.random() * 900 + 100);
    return n.slice(0, 24);
  }

  return {
    isRemote: function () { return remoteEnabled; },

    list: function () {
      if (remoteEnabled) {
        return db.collection(collectionName)
          .orderBy('created_at', 'desc')
          .get()
          .then(function (snapshot) {
            return snapshot.docs.map(function (doc) {
              var row = doc.data();
              return {
                id: doc.id,
                name: row.filename.replace(/\.(jpg|png)$/i, ''),
                image: row.image_url,
                created_at: row.created_at,
                x: row.x, y: row.y, rotation: row.rotation, scale: row.scale
              };
            });
          });
      }
      return Promise.resolve(localList());
    },

    // position = { x, y, rotation, scale } — posición inicial elegida
    // por quien llama (el HTML sabe el tamaño real del espacio; acá
    // solo se persiste tal cual, compartida para todos los visitantes)
    // ext = extensión real del archivo ("jpg" o "png"; default "jpg"
    // para no romper la colección existente de "dejá tu foto")
    save: function (rawName, dataURL, position, ext) {
      var fileExt = ext || 'jpg';
      var mime = fileExt === 'png' ? 'image/png' : 'image/jpeg';
      var displayName = sanitizeDisplayName(rawName);
      var pos = position || {};
      var createdAt = new Date().toISOString();

      if (remoteEnabled) {
        return shrinkDataUrlIfNeeded(dataURL, mime).then(function (safeDataUrl) {
          var docData = {
            filename: displayName + '.' + fileExt,
            image_url: safeDataUrl,
            created_at: createdAt,
            x: pos.x != null ? pos.x : null,
            y: pos.y != null ? pos.y : null,
            rotation: pos.rotation != null ? pos.rotation : null,
            scale: pos.scale != null ? pos.scale : null
          };
          return db.collection(collectionName).add(docData).then(function (docRef) {
            return {
              id: docRef.id,
              name: displayName,
              image: safeDataUrl,
              created_at: createdAt,
              x: pos.x, y: pos.y, rotation: pos.rotation, scale: pos.scale
            };
          });
        });
      }

      return localSave({
        id: 'local-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        name: displayName,
        image: dataURL,
        created_at: createdAt,
        x: pos.x, y: pos.y, rotation: pos.rotation, scale: pos.scale
      });
    },

    // patch = { x, y } (o también rotation/scale si algún día hiciera
    // falta) — se llama al soltar una foto arrastrada. Nunca toca
    // filename/image_url: en modo remoto eso además está bloqueado por
    // las Rules de firebase/firestore.rules (solo permiten tocar esos
    // 4 campos en un update).
    updatePosition: function (id, patch) {
      if (remoteEnabled) {
        return db.collection(collectionName).doc(id).update(patch);
      }
      var list = localList();
      var found = list.filter(function (p) { return p.id === id; })[0];
      if (found) {
        for (var key in patch) { if (patch.hasOwnProperty(key)) found[key] = patch[key]; }
        try { localStorage.setItem(localKey, JSON.stringify(list)); } catch (e) {}
      }
      return Promise.resolve();
    },

    // avisa cuando OTRO cliente (o esta misma pestaña) mueve una foto,
    // vía Firestore Realtime — onUpdate recibe el documento nuevo
    // completo. Solo reacciona a cambios en documentos YA existentes
    // (type === 'modified'), nunca a los altas que ya trajo list() —
    // mismo comportamiento que antes con Supabase Realtime (solo
    // escuchaba UPDATE, nunca INSERT). Devuelve una función para
    // cancelar la suscripción.
    subscribePositions: function (onUpdate) {
      if (!remoteEnabled) return function () {};
      var unsubscribe = db.collection(collectionName).onSnapshot(function (snapshot) {
        snapshot.docChanges().forEach(function (change) {
          if (change.type !== 'modified') return;
          var row = change.doc.data();
          row.id = change.doc.id;
          onUpdate(row);
        });
      });
      return unsubscribe;
    }
  };
}

var PhotoStore = createPhotoStore('visitor-photos', 'visitor_photos', 'mi-casa-deja-tu-foto');
