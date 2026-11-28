console.log("Iniciando carga de JavaScript...");

const STORAGE_KEY = "pigota_junta_app_v1";
const AUTH_STORAGE_KEY = "pigota_firebase_auth_v1";
const JUNTA_AUTH_KEY = "pigota_junta_auth_v1";
const VESTUARI_AUTH_KEY = "pigota_vestuari_auth_v1";
const KNOWN_SORTIDES_KEY = "lapigota_known_sortides_v1";
const PENDING_SORTIDA_NOTIFICATIONS_KEY = "lapigota_pending_sortida_notifications_v1";

// PWA Installation
let deferredPrompt;
const pwaInstallButton = document.getElementById('pwa-install-btn');

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (pwaInstallButton) {
        pwaInstallButton.style.display = 'block';
    }
});

if (pwaInstallButton) {
    pwaInstallButton.addEventListener('click', async () => {
        if (!deferredPrompt) return;
        deferredPrompt.prompt();
        const { outcome } = await deferredPrompt.userChoice;
        deferredPrompt = null;
        if (outcome === 'accepted') {
            pwaInstallButton.style.display = 'none';
        }
    });
}

window.addEventListener('appinstalled', () => {
    if (pwaInstallButton) {
        pwaInstallButton.style.display = 'none';
    }
});

// Inicializar Firebase
let firebaseApp = null;
let firebaseAuth = null;
let firebaseDatabase = null;
let firebaseDataListener = null;

function isFirebaseAuthenticated() {
    return Boolean(authState.user || firebaseAuth?.currentUser);
}

function initializeFirebase() {
    if (!FIREBASE_CONFIG.enabled || firebaseApp) return;

    try {
        const { enabled, ...firebaseConfig } = FIREBASE_CONFIG;
        firebaseApp = firebase.initializeApp(firebaseConfig);
        firebaseAuth = firebase.auth();
        firebaseDatabase = firebase.database();
        console.log("Firebase inicializado correctamente");

        firebaseAuth.onAuthStateChanged((user) => {
            if (user) {
                authState.user = user;
                saveAuthState();
                setSyncStatus("syncing", "Sessio iniciada");
                loadStateFromFirebase();
                setupFirebaseRealtimeListener();
            } else {
                authState.user = null;
                saveAuthState();
                teardownFirebaseRealtimeListener();
                setSyncStatus("offline", "Local");
            }
        });
    } catch (error) {
        console.error("Error inicializando Firebase:", error);
    }
}

// Funciones de Firebase para reemplazar PocketBase
async function loginFirebase(email, password) {
    if (!FIREBASE_CONFIG.enabled || !firebaseAuth) {
        throw new Error("Firebase no está configurado");
    }
    
    try {
        const userCredential = await firebaseAuth.signInWithEmailAndPassword(email, password);
        authState.user = userCredential.user;
        saveAuthState();
        setSyncStatus("syncing", "Sessio iniciada");
        console.log("Login Firebase exitoso");
    } catch (error) {
        console.error("Error login Firebase:", error);
        throw new Error(`Login Firebase failed: ${error.message}`);
    }
}

async function logoutFirebase() {
    if (!FIREBASE_CONFIG.enabled || !firebaseAuth) return;
    
    try {
        await firebaseAuth.signOut();
        authState.user = null;
        saveAuthState();
        setSyncStatus("offline", "Local");
        console.log("Logout Firebase exitoso");
    } catch (error) {
        console.error("Error logout Firebase:", error);
    }
}

async function fetchFirebaseData() {
    if (!FIREBASE_CONFIG.enabled || !firebaseDatabase) return null;
    
    try {
        const snapshot = await firebaseDatabase.ref(STORAGE_KEY).once('value');
        const data = snapshot.val();
        return data ? JSON.parse(data) : null;
    } catch (error) {
        console.error("Error fetching Firebase data:", error);
        return null;
    }
}

async function persistStateToFirebase() {
    if (!FIREBASE_CONFIG.enabled || !firebaseDatabase || !isFirebaseAuthenticated()) return;
    remoteSyncInProgress = true;
    setSyncStatus("syncing", "Sincronitzant...");

    try {
        await firebaseDatabase.ref(STORAGE_KEY).set(JSON.stringify(state));
        setSyncStatus("ok", "Sincronitzat");
    } catch (error) {
        console.warn("Firebase save fallback to localStorage only:", error);
        setSyncStatus("error", `Error Firebase: ${error.message}`);
    } finally {
        remoteSyncInProgress = false;
    }
}

function mergeLocalRecentFormResponses(remoteState) {
    if (!Array.isArray(remoteState?.sortides) || !Array.isArray(state?.sortides)) return false;
    let mergedAny = false;
    const remoteStateUpdatedAt = Date.parse(remoteState.updatedAt || '') || 0;

    state.sortides.forEach(localSortida => {
        const remoteSortida = remoteState.sortides.find(item =>
            item?.nom === localSortida?.nom && item?.data === localSortida?.data && item?.lloc === localSortida?.lloc
        );
        if (!remoteSortida || !Array.isArray(localSortida.assistencia)) return;
        if (!Array.isArray(remoteSortida.assistencia)) remoteSortida.assistencia = [];

        localSortida.assistencia.forEach(localResponse => {
            const localName = String(localResponse?.nom || '').trim().toLocaleLowerCase('ca');
            if (!localName) return;
            const remoteIndex = remoteSortida.assistencia.findIndex(response =>
                String(response?.nom || '').trim().toLocaleLowerCase('ca') === localName
            );

            if (remoteIndex < 0) {
                const localUpdatedAt = Date.parse(localResponse.updatedAt || '') || 0;
                if (!remoteStateUpdatedAt || localUpdatedAt > remoteStateUpdatedAt) {
                    remoteSortida.assistencia.push(structuredClone(localResponse));
                    mergedAny = true;
                }
                return;
            }

            const remoteResponse = remoteSortida.assistencia[remoteIndex];
            const localUpdatedAt = Date.parse(localResponse.updatedAt || '') || 0;
            const remoteUpdatedAt = Date.parse(remoteResponse.updatedAt || '') || 0;
            if (localUpdatedAt > remoteUpdatedAt) {
                remoteSortida.assistencia[remoteIndex] = structuredClone(localResponse);
                mergedAny = true;
            }
        });
    });

    return mergedAny;
}

function applyRemoteState(parsedData) {
    if (!parsedData || typeof parsedData !== "object") return;

    console.log("Datos recibidos de Firebase:", parsedData);
    console.log("Estado local antes:", state);

    const nextState = { ...structuredClone(defaultData), ...parsedData };
    const localResponsesMerged = mergeLocalRecentFormResponses(nextState);
    state = nextState;
    normalizeState();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    detectNewRemoteSortides(state.sortides);

    console.log("Estado después de aplicar:", state);

    renderAll({ persist: false });
    checkAssaigReminders();
    if (localResponsesMerged) queueRemoteSave();
}

async function loadStateFromFirebase() {
    if (!FIREBASE_CONFIG.enabled || !firebaseDatabase || !isFirebaseAuthenticated()) return;

    try {
        setSyncStatus("syncing", "Carregant desde Firebase...");
        const snapshot = await firebaseDatabase.ref(STORAGE_KEY).once("value");
        const data = snapshot.val();

        if (data) {
            // Si hay datos en Firebase, pero también tenemos datos locales más recientes
            // Guardar los datos locales en Firebase en lugar de sobrescribir
            const localData = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
            const firebaseData = JSON.parse(data);

            // Comparar timestamps si existen
            const localTimestamp = localData.updatedAt || 0;
            const firebaseTimestamp = firebaseData.updatedAt || 0;

            if (localTimestamp > firebaseTimestamp) {
                // Datos locales más recientes, guardar en Firebase
                console.log("Datos locales más recientes, guardando en Firebase");
                localData.updatedAt = new Date().toISOString();
                await firebaseDatabase.ref(STORAGE_KEY).set(JSON.stringify(localData));
                setSyncStatus("ok", "Sincronitzat (locals actualitzats)");
            } else {
                // Datos de Firebase más recientes, cargarlos
                console.log("Datos de Firebase más recientes, cargando");
                applyRemoteState(firebaseData);
                setSyncStatus("ok", "Sincronitzat des de Firebase");
            }
        } else {
            console.log("No hay datos en Firebase, guardando estado local");
            // No hay datos en Firebase, guardar los locales
            const localData = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
            localData.updatedAt = new Date().toISOString();
            await firebaseDatabase.ref(STORAGE_KEY).set(JSON.stringify(localData));
            setSyncStatus("ok", "Sincronitzat (primera vegada)");
        }
    } catch (error) {
        console.error("Error cargando estado desde Firebase:", error);
        setSyncStatus("error", "Error carregant Firebase");
    }
}

function setupFirebaseRealtimeListener() {
    if (!FIREBASE_CONFIG.enabled || !firebaseDatabase || !isFirebaseAuthenticated()) return;

    teardownFirebaseRealtimeListener();

    try {
        firebaseDataListener = (snapshot) => {
            if (remoteSyncInProgress) return;
            const data = snapshot.val();
            if (!data) return;
            applyRemoteState(JSON.parse(data));
            setSyncStatus("ok", "Sincronitzat en temps real");
        };
        firebaseDatabase.ref(STORAGE_KEY).on("value", firebaseDataListener);
    } catch (error) {
        console.error("Error configurando listener en tiempo real:", error);
    }
}

function teardownFirebaseRealtimeListener() {
    if (!firebaseDatabase || !firebaseDataListener) return;
    firebaseDatabase.ref(STORAGE_KEY).off("value", firebaseDataListener);
    firebaseDataListener = null;
}

const FIREBASE_CONFIG = {
    enabled: true, // Activado para implementación limpia
    apiKey: "AIzaSyDE3mNpoFrblrdEJYgF0gegW6MjNgA32pc",
    authDomain: "la-pigota.firebaseapp.com",
    databaseURL: "https://la-pigota-default-rtdb.europe-west1.firebasedatabase.app",
    projectId: "la-pigota",
    storageBucket: "la-pigota.firebasestorage.app",
    messagingSenderId: "211669164649",
    appId: "1:211669164649:web:daeb4f52d8def6276278f8",
    measurementId: "G-79XHY204E2"
};

// PocketBase desactivado (stub para evitar ReferenceError en codigo legacy)
const PB_CONFIG = { enabled: false };
const PB_ADMIN_EMAIL = "";
const PB_ADMIN_PASSWORD = "";

function buildPocketBaseUrl() {
    return "about:blank";
}

// Sistema de notificaciones
const NOTIFICATION_CONFIG = {
    enabled: true,
    vapidPublicKey: "BL YOUR_VAPID_PUBLIC_KEY_HERE", // Para web push real - generar con web-push
    useLocalNotifications: true // Usar notificaciones locales como demo hasta configurar VAPID
};
const SAVE_DEBOUNCE_MS = 500;
const REALTIME_SYNC_INTERVAL = 2000;
let remoteSaveTimer = null;
let remoteSyncInProgress = false;
let realtimeSyncTimer = null;
let juntaAuthenticated = false; // No persistir en localStorage para que se pida cada refresco
let vestuariAuthenticated = false; // No persistir en localStorage para que se pida cada refresco
let sortidaNotificationsInProgress = false;

console.log("Configuración básica cargada correctamente");
let syncStatus = {
    mode: "offline",
    message: "Local"
};
let authState = loadAuthState();

// Sistema de notificaciones
async function requestNotificationPermission() {
    if (!("Notification" in window)) {
        console.log("Este navegador no soporta notificaciones");
        alert("El teu navegador no suporta notificacions.");
        return false;
    }
    
    if (Notification.permission === "granted") {
        updateNotificationButton(true);
        await processPendingSortidaNotifications();
        return true;
    }
    
    if (Notification.permission !== "denied") {
        const permission = await Notification.requestPermission();
        updateNotificationButton(permission === "granted");
        
        // Si se concede el permiso, suscribirse a PocketBase Push
        if (permission === "granted") {
            await subscribeToPocketBasePush();
            await processPendingSortidaNotifications();
        }
        
        return permission === "granted";
    } else {
        alert("Les notificacions estan bloquejades. Activa-les a la configuració del navegador.");
        updateNotificationButton(false);
    }
    
    return false;
}

// Sistema de suscripción a PocketBase Push (para futuro)
async function subscribeToPocketBasePush() {
    try {
        // Registrar service worker para push
        const registration = await navigator.serviceWorker.ready;
        
        // En el futuro, esto se conectará con tu PocketBase local
        // Necesitarás configurar las claves VAPID en PocketBase
        const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(NOTIFICATION_CONFIG.vapidPublicKey)
        });
        
        // Enviar la suscripción a PocketBase
        if (PB_CONFIG.enabled && authState.token) {
            await fetch(`${PB_CONFIG.baseUrl}/api/collections/push_subscriptions/records`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${authState.token}`
                },
                body: JSON.stringify({
                    subscription: subscription.toJSON(),
                    userId: authState.user?.id,
                    userAgent: navigator.userAgent
                })
            });
        }
        
        console.log("Suscrito a PocketBase Push correctamente");
        return true;
    } catch (error) {
        console.warn("Error al suscribirse a PocketBase Push:", error);
        // Si falla, seguir con notificaciones locales
        return false;
    }
}

// Utilidad para convertir VAPID key
function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding)
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

function updateNotificationButton(enabled) {
    const btn = document.getElementById("notification-btn");
    if (btn) {
        if (enabled) {
            btn.innerHTML = '<i class="fas fa-bell"></i>';
            btn.classList.add("notification-active");
            btn.title = "Notificacions activades";
        } else {
            btn.innerHTML = '<i class="fas fa-bell-slash"></i>';
            btn.classList.remove("notification-active");
            btn.title = "Activar notificacions";
        }
    }
}

// Inicializar estado del botón de notificaciones
function initializeNotificationButton() {
    if ("Notification" in window) {
        updateNotificationButton(Notification.permission === "granted");
    } else {
        const btn = document.getElementById("notification-btn");
        if (btn) {
            btn.style.display = "none";
        }
    }
}

async function sendLocalNotification(title, body, options = {}) {
    if (!NOTIFICATION_CONFIG.enabled) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return false;

    const notificationOptions = {
        body,
        icon: '/ApPigota/img/logoPi.jpeg',
        badge: '/ApPigota/img/logoPi.jpeg',
        vibrate: [200, 100, 200],
        ...options
    };

    try {
        if ('serviceWorker' in navigator) {
            const registration = await navigator.serviceWorker.ready;
            await registration.showNotification(title, notificationOptions);
        } else {
            new Notification(title, notificationOptions);
        }
        return true;
    } catch (error) {
        console.warn('No s’ha pogut mostrar la notificació:', error);
        return false;
    }
}

function sendSortidaNotification(sortida) {
    queueSortidaNotification(sortida);
    markSortidaAsKnown(sortida);
    processPendingSortidaNotifications();
}

function getSortidaNotificationId(sortida) {
    return String(sortida?.id || `${sortida?.nom || ''}|${sortida?.data || ''}|${sortida?.lloc || ''}`);
}

function readStoredJson(key, fallback) {
    try {
        return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback;
    } catch {
        return fallback;
    }
}

function initializeSortidaNotificationBaseline() {
    if (localStorage.getItem(KNOWN_SORTIDES_KEY) !== null) return;
    const knownIds = (state.sortides || []).map(getSortidaNotificationId);
    localStorage.setItem(KNOWN_SORTIDES_KEY, JSON.stringify(knownIds));
}

function markSortidaAsKnown(sortida) {
    const knownIds = readStoredJson(KNOWN_SORTIDES_KEY, []);
    const id = getSortidaNotificationId(sortida);
    if (!knownIds.includes(id)) knownIds.push(id);
    localStorage.setItem(KNOWN_SORTIDES_KEY, JSON.stringify(knownIds));
}

function queueSortidaNotification(sortida) {
    if (!sortida) return;
    const pending = readStoredJson(PENDING_SORTIDA_NOTIFICATIONS_KEY, []);
    const id = getSortidaNotificationId(sortida);
    if (pending.some(item => item.id === id)) return;
    pending.push({
        id,
        nom: String(sortida.nom || 'Nova sortida'),
        data: String(sortida.data || ''),
        lloc: String(sortida.lloc || '')
    });
    localStorage.setItem(PENDING_SORTIDA_NOTIFICATIONS_KEY, JSON.stringify(pending));
}

function detectNewRemoteSortides(sortides) {
    const incoming = Array.isArray(sortides) ? sortides : [];
    const knownIds = readStoredJson(KNOWN_SORTIDES_KEY, null);
    if (!Array.isArray(knownIds)) {
        localStorage.setItem(KNOWN_SORTIDES_KEY, JSON.stringify(incoming.map(getSortidaNotificationId)));
        return;
    }

    incoming.forEach(sortida => {
        const id = getSortidaNotificationId(sortida);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const eventDate = sortida?.data ? new Date(`${sortida.data}T00:00:00`) : null;
        if (!knownIds.includes(id) && eventDate && eventDate >= today) queueSortidaNotification(sortida);
    });
    localStorage.setItem(KNOWN_SORTIDES_KEY, JSON.stringify(
        Array.from(new Set([...knownIds, ...incoming.map(getSortidaNotificationId)]))
    ));
    processPendingSortidaNotifications();
}

async function processPendingSortidaNotifications() {
    if (sortidaNotificationsInProgress) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    sortidaNotificationsInProgress = true;
    const pending = readStoredJson(PENDING_SORTIDA_NOTIFICATIONS_KEY, []);
    const remaining = [];
    try {
        for (const sortida of pending) {
            const body = `${sortida.nom} - ${sortida.data ? formatDate(sortida.data) : ''}${sortida.lloc ? ` a ${sortida.lloc}` : ''}`;
            const shown = await sendLocalNotification('Nova sortida afegida! 🎉', body, {
                tag: `sortida-${sortida.id}`,
                requireInteraction: true
            });
            if (!shown) remaining.push(sortida);
        }
        localStorage.setItem(PENDING_SORTIDA_NOTIFICATIONS_KEY, JSON.stringify(remaining));
    } finally {
        sortidaNotificationsInProgress = false;
    }
}

// Enviar notificación push a través de PocketBase (para futuro)
async function sendPocketBasePushNotification(title, body, data = {}) {
    if (!PB_CONFIG.enabled) return;
    
    try {
        // En el futuro, esto enviará la notificación a través de tu PocketBase local
        // Necesitarás crear un endpoint en PocketBase o usar su sistema de webhooks
        const payload = {
            title: title,
            body: body,
            icon: "https://cdn-icons-png.flaticon.com/512/426/426833.png",
            badge: "https://cdn-icons-png.flaticon.com/512/426/426833.png",
            vibrate: [200, 100, 200],
            data: data,
            requireInteraction: true
        };
        
        // Aquí iría la llamada a tu endpoint de PocketBase para enviar push
        // await fetch(`${PB_CONFIG.baseUrl}/api/send-push`, {
        //     method: 'POST',
        //     headers: {
        //         'Content-Type': 'application/json',
        //         'Authorization': `Bearer ${authState.token}`
        //     },
        //     body: JSON.stringify(payload)
        // });
        
        console.log("Notificación PocketBase preparada:", payload);
    } catch (error) {
        console.warn("Error al enviar notificación PocketBase:", error);
    }
}

const defaultData = {
    juntaPassword: "junta2026",
    vestuariPassword: "vestuari2026",
    reservesRoba: [],
    recorridosMapa: {},
    junta: [
        {
            nom: "Pol",
            carrec: "President",
            color: "accent",
            funcions: [
                "Representacio externa amb Ajuntament i colles",
                "Coordinacio general de la junta",
                "Preparacio i conduccio d'assemblees",
                "Resolucio de conflictes interns"
            ]
        },
        {
            nom: "Jordi",
            carrec: "Secretari i vicepresident",
            color: "accent",
            funcions: [
                "Actes de reunions i assemblees",
                "Gestio documental i historic de decisions",
                "Convocatories i ordres del dia",
                "Segones claus de caixa"
            ]
        },
        {
            nom: "Marc",
            carrec: "Tresorer",
            color: "accent",
            funcions: [
                "Control de comptes i pressupost",
                "Subvencions",
                "Pagaments, factures i quotes",
                "Informe economic periodic"
            ]
        },
        {
            nom: "Oriol",
            carrec: "Cap de colla",
            color: "accent",
            funcions: [
                "Direccio de la colla",
                "Planificacio de correfocs i sortides",
                "Coordinacio de foc, tabals, vestuari i material",
                "Contacte amb organitzadors externs"
            ]
        },
        {
            nom: "Marta",
            carrec: "Vocal canalla i cohesio",
            color: "accent",
            funcions: [
                "Integracio d'infants amb tabals",
                "Acollida de noves families",
                "Activitats internes i cohesio"
            ]
        },
        {
            nom: "Alba",
            carrec: "Vocal comunicacio",
            color: "accent",
            funcions: [
                "Xarxes socials",
                "Comunicacio interna i difusions",
                "Enquestes de clima i satisfaccio",
                "Roba i marxandatge amb l'equip"
            ]
        },
        {
            nom: "Abraham",
            carrec: "Vocal manteniment i app",
            color: "accent",
            funcions: [
                "Manteniment i inventari",
                "Revisio de l'estat de les besties",
                "App de gestio La Pigota"
            ]
        }
    ],
    eixos: [
        "Organigrama",
        "Objectius curt termini",
        "Objectius mitja termini",
        "Temporalitat",
        "Sortides",
        "Pirotecnia",
        "Tabals",
        "Roba",
        "Canalla",
        "Subvencions",
        "Comunicacio"
    ],
    agendaBase: "Aprovacio acta anterior\n\nRepas de compromisos\n\nEstat de comptes\n\nAsseguranca i normativa\n\nEvents confirmats\n\nSortides d'agost\n\nTemes a tractar\n\nAcords i compromisos",
    comunicadores: ["President", "Secretari", "Vocal comunicacio"],
    membresColla: [
        "Abraham Fernandez",
        "Adria Figuerola",
        "Adriana Mato",
        "Alba Giralt",
        "Alba Pozuelo",
        "Alba Rullo",
        "Albert Bataller",
        "Anna Fortuny",
        "Aral Bataller",
        "Aran Jepus",
        "Ariadna Vallve",
        "Aurembiaix Vallve",
        "Bea Bellalta",
        "Carles Vallve",
        "Chema Martinez",
        "Cristian Pujol",
        "David Jansa",
        "Edu Ruiz",
        "Eira Martinez",
        "Elba Duch",
        "Eloi Macias",
        "Emma Fernandez",
        "Ermessenda Vallve",
        "Eudald Duch",
        "Feliu Fortuny",
        "Hicham Jannati",
        "Izan Fernandez",
        "Jordi Duch",
        "Jordi Munte",
        "Leia Coll",
        "Llorenc Jansa",
        "Lluis Vallve",
        "Loli Guillen",
        "Luca Fernandez",
        "Lydia Prieto",
        "Manel Jepus",
        "Marc Sanchez",
        "Maria Tarrago",
        "Marta Pellicer",
        "Marti Pons",
        "Martina Jepus",
        "Mireia de Almeida",
        "Montse Roige",
        "Nuria Princep",
        "Oriol Vallve",
        "Oscar Macias",
        "Otger Coll",
        "Pau Coll",
        "Pau Munte",
        "Pep Munte",
        "Pol Munte",
        "Remei Marsal",
        "Richi Balaguer",
        "Sonia Martos",
        "Xana Laviana"
    ],
    formulariPreguntes: [
        { id: "nom", text: "Nom i cognom", tipus: "nom", requerida: true },
        { id: "resposta", text: "Vindras a aquesta sortida?", tipus: "assistencia", requerida: true },
        { id: "nens", text: "Quants nens vindran amb tu?", tipus: "numero" },
        { id: "menjar", text: "Tema menjar o observacions d'al.lergies", tipus: "text" },
        { id: "acompanyants", text: "Qui ve amb tu de petits?", tipus: "acompanyants", fixa: true }
    ],
    bestiari: [
        { nom: "Av fènix", poblacio: "Pobla de Mafumet", feina: "Bestia", contacteNom: "Manel", contacteTelefon: "685 965 582" },
        { nom: "Av fènix", poblacio: "Pobla de Mafumet", feina: "Bestia", contacteNom: "Jose A Gomez", contacteTelefon: "635 646 163" },
        { nom: "Badalot", poblacio: "Arboç", feina: "Bestia", contacteNom: "Sisco", contacteTelefon: "615 096 199" },
        { nom: "Badalot", poblacio: "Arboç", feina: "Bestia", contacteNom: "Albert", contacteTelefon: "676 104 986" },
        { nom: "Borinot foc", poblacio: "Vendrell", feina: "Bestia", contacteNom: "Jordi Sendra", contacteTelefon: "608 496 281" },
        { nom: "Drac foc el tallot", poblacio: "Vendrell", feina: "Bestia", contacteNom: "Anna Garí", contacteTelefon: "651 395 382" },
        { nom: "Drac foc el tallot", poblacio: "Vendrell", feina: "Bestia", contacteNom: "Judit Barreiro", contacteTelefon: "654 843 759" },
        { nom: "Drac Bellvei", poblacio: "Bellvei", feina: "Bestia", contacteNom: "Joan Hilario", contacteTelefon: "660 850 109" },
        { nom: "Drac de foc el Cabrot", poblacio: "Vendrell", feina: "Bestia", contacteNom: "Marc Rodero", contacteTelefon: "608 900 385" },
        { nom: "Drac de foc el Cabrot", poblacio: "Vendrell", feina: "Bestia", contacteNom: "Javi Escamilla", contacteTelefon: "616 504 494" },
        { nom: "Drac font del Xum", poblacio: "Canyelles", feina: "Bestia", contacteNom: "Esther Romero", contacteTelefon: "691 897 018" },
        { nom: "Drac de la Gornal", poblacio: "Gornal", feina: "Bestia", contacteNom: "Sònia Palau", contacteTelefon: "649 792 742" },
        { nom: "Drac de Reus", poblacio: "Reus", feina: "Bestia", contacteNom: "Joan Martí", contacteTelefon: "601 431 874" },
        { nom: "Drac de Reus", poblacio: "Reus", feina: "Bestia", contacteNom: "Sergi Cotea", contacteTelefon: "653 785 948" },
        { nom: "Drac St. Jaume dels Domenys", poblacio: "Domenys", feina: "Bestia", contacteNom: "Marc Palau", contacteTelefon: "615 075 350" },
        { nom: "Drac Sta. Margarida", poblacio: "La Riera", feina: "Bestia", contacteNom: "Eduard Sedó", contacteTelefon: "622 045 952" },
        { nom: "Drac petit", poblacio: "Reus", feina: "Bestia", contacteNom: "Francesc Parra", contacteTelefon: "636 468 731" },
        { nom: "Draga", poblacio: "Cunit", feina: "Bestia", contacteNom: "Iván Escardó", contacteTelefon: "675 371 001" },
        { nom: "Draco", poblacio: "Cunit", feina: "Bestia", contacteNom: "Sandra Vidal", contacteTelefon: "661 710 609" },
        { nom: "Draco", poblacio: "Cunit", feina: "Bestia", contacteNom: "Lluis Urgell", contacteTelefon: "" },
        { nom: "Draco", poblacio: "Cunit", feina: "Bestia", contacteNom: "Imma Urgell", contacteTelefon: "647 571 022" },
        { nom: "Marrà", poblacio: "Rodonyà", feina: "Bestia", contacteNom: "Anna Figuera", contacteTelefon: "616 804 896" }
    ],
    reunions: [
        {
            data: "2026-04-17",
            titol: "Primera reunio de la nova junta",
            acords: "Parlar be els temes importants, ordenar la informacio per apartats i treballar pas a pas per evitar caos.",
            acta: "",
            arxivada: false
        },
        {
            data: "2026-05-11",
            titol: "Assemblea Pigota",
            acords: "Ratificar organigrama, repassar calendari d'events, revisar tasques obertes i concretar decisions sobre canalla, whatsapp, banc i funcionament intern.",
            acta: "President: Pol Munte. Tresorer: Marc Sanchez. Secretari: Jordi Duch. Cap de colla: Oriol Vallve. Vocals: Marta Pellicer, Alba Rullo i Abraham Fernandez.\n\nPendent de confirmar: cap de tabals amb Manel Jepus, i roba amb Alba Pozuelo i Montse Roige.\n\nEs proposa grup de WhatsApp unidireccional per a la colla, amb comunicacio vehiculada des de la junta.\n\nEs decideix impulsar el Dia de la Pigota els divendres per assaig, canalla i cohesio.\n\nQueden pendents temes de targeta Makro, canvi d'entitat bancaria, claus de tresoreria, contrasenyes i pujada d'actes al Drive.",
            arxivada: false
        }
    ],
    documents: [
        {
            id: 1,
            titol: "Estatuts de la colla",
            categoria: "Normativa",
            data: "2026-01-15",
            descripcio: "Document oficial amb els estatuts de la colla",
            arxivada: false,
            nomArxiu: null,
            tipusArxiu: null,
            contingutArxiu: null
        }
    ],
    tasques: [
        {
            titol: "Presentar subvencio de bestiari",
            responsable: "Marc",
            prioritat: "alta",
            detall: "Revisar que hi pot entrar i que es vol fer enguany.",
            estat: "oberta"
        },
        {
            titol: "Reparar besties petites",
            responsable: "Abraham",
            prioritat: "alta",
            detall: "Fer llista de reparacions i valorar cost.",
            estat: "oberta"
        },
        {
            titol: "Reparar carro de la grossa",
            responsable: "Abraham",
            prioritat: "alta",
            detall: "Coordinar revisio al taller comentat amb Llorenc.",
            estat: "oberta"
        },
        {
            titol: "Recollir les 6 parelles de baquetes ja pagades",
            responsable: "Cap de tabals",
            prioritat: "mitjana",
            detall: "Material pendent de recollir per tabals.",
            estat: "oberta"
        },
        {
            titol: "Revisar mocadors ignifugs",
            responsable: "Alba",
            prioritat: "mitjana",
            detall: "Demanar pressupost i comprovar stock actual.",
            estat: "oberta"
        },
        {
            titol: "Proposta sudadera 10 anys",
            responsable: "Alba",
            prioritat: "baixa",
            detall: "Valorar disseny lateral i model per encarrecs.",
            estat: "oberta"
        },
        {
            titol: "Calendari de dies d'assaig per noves incorporacions",
            responsable: "Oriol",
            prioritat: "alta",
            detall: "Definir dies concrets per provar i no fer proves en sortides.",
            estat: "oberta"
        },
        {
            titol: "Pressupost del correfoc de la Nou",
            responsable: "Pol",
            prioritat: "mitjana",
            detall: "Preparar pressupost si la junta ho veu viable per al juliol.",
            estat: "oberta"
        },
        {
            titol: "Certificat entitat digital",
            responsable: "Pol Marxant",
            prioritat: "alta",
            detall: "Parlar amb l'Ari per veure com i quan s'ha de fer.",
            estat: "oberta"
        },
        {
            titol: "Firma canvi de compte bancari",
            responsable: "Marc Sanchez",
            prioritat: "alta",
            detall: "Mirar una altra entitat per evitar comissions i preparar el canvi.",
            estat: "oberta"
        },
        {
            titol: "Caps de drac impressio 3D",
            responsable: "Jordi Duch",
            prioritat: "mitjana",
            detall: "Demanar pressupost per imprimir diversos caps de drac en 3D.",
            estat: "oberta"
        },
        {
            titol: "Tour voluntaris etapa 2",
            responsable: "Oriol Vallve",
            prioritat: "mitjana",
            detall: "Buscar i apuntar la colla com a voluntaris al Tour de Franca.",
            estat: "oberta"
        },
        {
            titol: "Demanar targeta Makro",
            responsable: "Tresoreria",
            prioritat: "baixa",
            detall: "Queda pendent tramitar la targeta Makro.",
            estat: "oberta"
        }
    ],
    sortides: [
        {
            nom: "Correfoc de la Nou",
            lloc: "La Nou",
            data: "2026-07-15",
            estat: "pendent pressupost",
            notes: "L'alcaldessa ha preguntat si es vol fer petites i grossa. Cal valorar caps de setmana i pressupost.",
            piroUsada: {
                carretilles: 0,
                infantils: 0,
                brolladors: 0,
                efectes: 0
            },
            assistencia: []
        },
        {
            nom: "La Pobla - Festa del Gall",
            lloc: "La Pobla",
            data: "2026-07-25",
            estat: "en proces",
            notes: "Parlar amb els del Gall. Prevista per adults i infantils.",
            piroUsada: {
                carretilles: 0,
                infantils: 0,
                brolladors: 0,
                efectes: 0
            },
            assistencia: []
        },
        {
            nom: "Creixell",
            lloc: "Creixell",
            data: "2026-08-01",
            estat: "pendent de tancar",
            notes: "Encara no esta tancat, cal parlar-hi.",
            piroUsada: {
                carretilles: 0,
                infantils: 0,
                brolladors: 0,
                efectes: 0
            },
            assistencia: []
        },
        {
            nom: "Dinar i assaig de colla",
            lloc: "La Pobla",
            data: "2026-06-07",
            estat: "pendent",
            notes: "Quedar tots, fer dinar i assaig de correfocs. El Pol fara paella.",
            piroUsada: {
                carretilles: 0,
                infantils: 0,
                brolladors: 0,
                efectes: 0
            },
            assistencia: []
        }
    ],
    piroStock: {
        carretilles: 500,
        infantils: 150,
        brolladors: 40,
        efectes: 12
    },
    vestuariStock: {
        dalt: { GA: 1, L: 0, M: 4, P: 7, ESPECIALS: 6, PI: 6, MI: 8, GI: 5, "TELA FINA M": 1 },
        baix: { G: 5, L: 0, M: 13, P: 3, ESPECIALS: 2, PIE: 3, Pi: 2, MI: 9, GI: 6, "TELA FINA MINI": 1, "TELA FINA M/P": 2 }
    },
    vestuariAssignacions: [
        // ADULTS
        { nom: "Albert Fortuny", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Llorenç Jansà", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Cristian Pujol", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "David Jansà", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Oriol Vallvé", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Adrià Seco", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Marc Sánchez", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Carles Vallvé", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Chema Martínez", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Jordi Duch", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Sònia Martos", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Richi Balaguer", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Oscar Macias", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Pol Munté", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Edu Ruiz", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Bea Bellalta", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Alba Giralt", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Pau Coll", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Anna Fortuny", daltTalla: "G", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" },
        { nom: "Remei Marçal", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Alba Pozuelo", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Manel Jepus", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Alba Rullo", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Xana Laviana", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Albert Bataller", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Marta Pellicer", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Mireia Almeida", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Rocío Cañero", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Claudia Pino", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Ari Vallvé", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" },
        { nom: "Nuria Príncep", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" },
        { nom: "Maria", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Montse", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        
        // INFANTILS
        { nom: "Martí Pons", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Eira Martínez", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Martina Jepus", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Aral Bataller", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Eudald Duch", daltTalla: "", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Otger Coll", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Aurembiaix Vallvé", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Elba Duch", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "M", baixEstat: "guardarropa" },
        { nom: "Pep Munté", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Pau Munté", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "PE", baixEstat: "guardarropa" },
        { nom: "Ermessenda Vallvé", daltTalla: "ESPECIALS", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" },
        { nom: "Feliu Fortuny", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Leia Coll", daltTalla: "ESPECIALS", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" },
        { nom: "Aran Jepus", daltTalla: "", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" },
        { nom: "Eloi Macias", daltTalla: "ESPECIALS", daltEstat: "persona", baixTalla: "ESPECIALS", baixEstat: "persona" },
        { nom: "Jordi Munté", daltTalla: "", daltEstat: "guardarropa", baixTalla: "", baixEstat: "guardarropa" },
        
        // NUEVOS INFANTILES
        { nom: "Izan", daltTalla: "M", daltEstat: "guardarropa", baixTalla: "G", baixEstat: "guardarropa" },
        { nom: "Emma", daltTalla: "P", daltEstat: "guardarropa", baixTalla: "P", baixEstat: "guardarropa" },
        { nom: "Luca", daltTalla: "ESPECIALS", daltEstat: "guardarropa", baixTalla: "ESPECIALS", baixEstat: "guardarropa" }
    ],
    tabalers: [], // Se mantiene por compatibilidad pero no se muestra en la UI
    assajos: [], // Estructura: { id, data, hora, lloc, notes, canvis: { hora, lloc, cancelat }, recordatorisActivados: true, assistencia: { userId: { estat: 'confirmat'|'no'|'duda', instrument: 'tabal'|'caixa'|'timbal'|'bombo' } }, xat: [] }
    ritmos: [
        { nom: "Toc de sortida", tipus: "marxa", fitxerAudio: "", descripcio: "Ritme bàsic per començar els correfocs" },
        { nom: "Marxa del dimoni", tipus: "marxa", fitxerAudio: "", descripcio: "Marxa tradicional de la colla" },
        { nom: "Ball de diables", tipus: "ball", fitxerAudio: "", descripcio: "Ritme per al ball tradicional" }
    ],
    estatTabals: [],
    bestiari: [
        {
            nom: "Carro de la Grossa",
            poblacio: "La Pobla",
            feina: "Coordinar revisió al taller comentat amb Llorenç.",
            contacteNom: "Llorenç (Taller)",
            contacteTelefon: "600112233"
        },
        {
            nom: "Bèsties Petites",
            poblacio: "La Pobla",
            feina: "Revisió de pintura i fusta realitzada correctament.",
            contacteNom: "Abraham",
            contacteTelefon: "699887766"
        }
    ]
};

let state = loadState();
let isFreshInstall = !localStorage.getItem(STORAGE_KEY);
normalizeState();
if (isFreshInstall) {
    mergeSeedData();
}
initializeSortidaNotificationBaseline();

function loadState() {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return structuredClone(defaultData);
    try {
        const loadedState = { ...structuredClone(defaultData), ...JSON.parse(stored) };
        // Forzar que bestiari siempre use los datos por defecto más recientes
        if (defaultData.bestiari && defaultData.bestiari.length > 0) {
            loadedState.bestiari = defaultData.bestiari;
        }
        return loadedState;
    } catch {
        return structuredClone(defaultData);
    }
}

function loadAuthState() {
    const stored = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!stored) return { token: "", user: null };
    try {
        const parsed = JSON.parse(stored);
        return {
            token: parsed?.token || "",
            user: parsed?.user || null
        };
    } catch {
        return { token: "", user: null };
    }
}

function saveAuthState() {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(authState));
    updateAuthStatus();
}

function saveState() {
    state.updatedAt = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    queueRemoteSave();
    updateSyncStatus();
}

function queueRemoteSave() {
    if (!FIREBASE_CONFIG.enabled || !isFirebaseAuthenticated()) return;
    window.clearTimeout(remoteSaveTimer);
    setSyncStatus("syncing", "Sincronitzant...");
    remoteSaveTimer = window.setTimeout(() => {
        persistStateToFirebase();
    }, SAVE_DEBOUNCE_MS);
}

function normalizeFormQuestions(value) {
    const baseQuestions = defaultData.formulariPreguntes;
    if (!Array.isArray(value)) {
        const oldValue = value || {};
        return baseQuestions.map((question) => ({
            ...question,
            text: question.id === "acompanyants" ? "Qui ve amb tu de petits?" : oldValue[question.id] || question.text
        }));
    }

    const byId = new Map();
    value.forEach((question) => {
        const isCompanionsQuestion = question?.id === "notes" || question?.pregunta_id === "notes"
            || question?.id === "acompanyants" || question?.pregunta_id === "acompanyants";
        const cleanText = (isCompanionsQuestion ? "Qui ve amb tu de petits?" : question?.text || "").trim();
        if (!cleanText) return;
        const id = isCompanionsQuestion ? "acompanyants" : question.id || question.pregunta_id || createQuestionId(cleanText);
        if (byId.has(id)) {
            byId.set(id, {
                ...byId.get(id),
                ...question,
                id,
                pregunta_id: id,
                text: cleanText,
                tipus: isCompanionsQuestion ? "acompanyants" : question.tipus || byId.get(id).tipus,
                fixa: isCompanionsQuestion ? true : Boolean(question.fixa || byId.get(id).fixa)
            });
            return;
        }
        const duplicate = Array.from(byId.values()).some(
            (item) => item.text.toLocaleLowerCase("ca") === cleanText.toLocaleLowerCase("ca")
        );
        if (!duplicate) {
            byId.set(id, {
                id,
                pregunta_id: question.pregunta_id || id,
                text: cleanText,
                tipus: isCompanionsQuestion ? "acompanyants" : question.tipus || "text",
                requerida: Boolean(question.requerida),
                fixa: isCompanionsQuestion || Boolean(question.fixa)
            });
        }
    });
    if (!byId.has("acompanyants")) {
        const companionsQuestion = baseQuestions.find((question) => question.id === "acompanyants");
        byId.set(companionsQuestion.id, { ...companionsQuestion });
    }
    return Array.from(byId.values());
}

function createQuestionId(text) {
    const base = text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 32) || "pregunta";
    let candidate = `extra-${base}`;
    let counter = 2;
    while (state?.formulariPreguntes?.some((question) => question.id === candidate)) {
        candidate = `extra-${base}-${counter}`;
        counter += 1;
    }
    return candidate;
}

function normalizeState() {
    if (!state || typeof state !== "object") {
        state = structuredClone(defaultData);
    }
    state.assajos = Array.isArray(state.assajos) ? state.assajos : (defaultData.assajos || []);
    state.tabalers = Array.isArray(state.tabalers) ? state.tabalers : (defaultData.tabalers || []);
    state.ritmos = Array.isArray(state.ritmos) && state.ritmos.length > 0 ? state.ritmos : (defaultData.ritmos || []);
    state.estatTabals = Array.isArray(state.estatTabals)
        ? state.estatTabals.map(item => ({
            numero: Number(item?.numero),
            estat: item?.estat === 'correcte' ? 'correcte' : 'revisar'
        })).filter(item => Number.isInteger(item.numero) && item.numero > 0)
        : structuredClone(defaultData.estatTabals);
    state.junta = Array.isArray(state.junta) && state.junta.length > 0 ? state.junta : (defaultData.junta || []);
    state.eixos = Array.isArray(state.eixos) && state.eixos.length > 0 ? state.eixos : (defaultData.eixos || []);
    state.comunicadores = Array.isArray(state.comunicadores) ? state.comunicadores : (defaultData.comunicadores || []);

    state.membresColla = Array.from(new Set([
        ...(defaultData.membresColla || []),
        ...(state.membresColla || [])
    ])).filter(Boolean).sort((a, b) => a.localeCompare(b, "ca"));
    state.formulariPreguntes = normalizeFormQuestions(state.formulariPreguntes);
    if (Array.isArray(state.agendaBase)) {
        state.agendaBase = state.agendaBase.join("\n\n");
    } else if (typeof state.agendaBase !== "string") {
        state.agendaBase = defaultData.agendaBase || "";
    }
    state.sortides = (Array.isArray(state.sortides) ? state.sortides : (defaultData.sortides || [])).map((sortida) => ({
        ...sortida,
        piroUsada: {
            carretilles: Number(sortida?.piroUsada?.carretilles || sortida?.piroReserva?.carretilles || 0),
            infantils: Number(sortida?.piroUsada?.infantils || sortida?.piroReserva?.infantils || 0),
            brolladors: Number(sortida?.piroUsada?.brolladors || sortida?.piroReserva?.brolladors || 0),
            efectes: Number(sortida?.piroUsada?.efectes || sortida?.piroReserva?.efectes || 0)
        },
        checklist: (sortida?.checklist || [
            { text: "Paperassa", feta: false },
            { text: "Enceses", feta: false },
            { text: "Piro preparada", feta: false },
            { text: "Transport i carrega", feta: false },
            { text: "Menjar i aigua", feta: false }
        ]).map((item) => ({
            text: item.text,
            feta: Boolean(item.feta)
        })),
        assistencia: (sortida?.assistencia || []).map((item) => ({
            nom: item.nom || "",
            resposta: item.resposta || "potser",
            nens: Number(item.nens || 0),
            menjar: item.menjar || "",
            notes: item.notes || "",
            acompanyants: Array.isArray(item.acompanyants)
                ? item.acompanyants.map((name) => String(name || "").trim()).filter(Boolean)
                : [],
            adultAcompanyants: Array.isArray(item.adultAcompanyants)
                ? item.adultAcompanyants.map((name) => String(name || "").trim()).filter(Boolean)
                : [],
            extra: item.extra || item.respostesExtra || {},
            updatedAt: item.updatedAt || ""
        }))
    }));
    state.reunions = (Array.isArray(state.reunions) ? state.reunions : (defaultData.reunions || [])).map((meeting) => ({
        ...meeting,
        acta: meeting?.acta || "",
        arxivada: Boolean(meeting?.arxivada)
    }));
    state.documents = (Array.isArray(state.documents) ? state.documents : (defaultData.documents || [])).map((doc) => ({
        ...doc,
        id: doc?.id || Date.now() + Math.random(),
        nomArxiu: doc?.nomArxiu || null,
        tipusArxiu: doc?.tipusArxiu || null,
        contingutArxiu: doc?.contingutArxiu || null,
        arxivada: Boolean(doc?.arxivada)
    }));
    state.tasques = (Array.isArray(state.tasques) ? state.tasques : (defaultData.tasques || [])).map((tasca) => ({
        ...tasca,
        titol: tasca.titol || "",
        responsable: tasca.responsable || "Junta",
        prioritat: tasca.prioritat || "mitjana",
        detall: tasca.detall || "",
        estat: tasca.estat || "oberta"
    }));
    state.bestiari = (Array.isArray(state.bestiari) && state.bestiari.length > 0 ? state.bestiari : (defaultData.bestiari || [])).map((bestia) => ({
        nom: bestia.nom || "",
        poblacio: bestia.poblacio || bestia.estat || "",
        feina: bestia.feina || bestia.detalls || "",
        contacteNom: bestia.contacteNom || "",
        contacteTelefon: bestia.contacteTelefon || ""
    }));
    
    state.reservesRoba = Array.isArray(state.reservesRoba) ? state.reservesRoba : [];
    state.extras = (Array.isArray(state.extras) ? state.extras : []).map((extra) => ({
        id: extra?.id || createExtraId(),
        titol: extra?.titol || "Extra",
        descripcio: extra?.descripcio || "",
        maximNumeros: Math.max(1, Number(extra?.maximNumeros) || 1),
        sortejat: Boolean(extra?.sortejat),
        tancat: Boolean(extra?.tancat),
        participants: (Array.isArray(extra?.participants) ? extra.participants : [])
            .map((participant) => ({
                id: participant?.id || createExtraId(),
                nom: String(participant?.nom || "").trim(),
                preferit: Number.isInteger(Number(participant?.preferit)) && Number(participant?.preferit) > 0
                    ? Number(participant?.preferit)
                    : null,
                assignat: Number.isInteger(Number(participant?.assignat)) && Number(participant?.assignat) > 0
                    ? Number(participant?.assignat)
                    : null
            }))
            .filter((participant) => participant.nom)
    }));
    state.vestuariAssignacions = Array.isArray(state.vestuariAssignacions) && state.vestuariAssignacions.length > 0 ? state.vestuariAssignacions : (defaultData.vestuariAssignacions || []);
    state.vestuariStock = state.vestuariStock || defaultData.vestuariStock;
    state.recorridosMapa = state.recorridosMapa || defaultData.recorridosMapa || {};
}

function cloneValue(value) {
    return JSON.parse(JSON.stringify(value));
}

function mergeSeedData() {
    const defaultMeetingTitles = new Set(state.reunions.map((item) => item.titol));
    defaultData.reunions.forEach((meeting) => {
        if (!defaultMeetingTitles.has(meeting.titol)) {
            state.reunions.push(cloneValue(meeting));
        }
    });

    const defaultTaskTitles = new Set(state.tasques.map((item) => item.titol));
    defaultData.tasques.forEach((task) => {
        if (!defaultTaskTitles.has(task.titol)) {
            state.tasques.push(cloneValue(task));
        }
    });

    const defaultDocTitles = new Set(state.documents.map((item) => item.titol));
    defaultData.documents.forEach((doc) => {
        if (!defaultDocTitles.has(doc.titol)) {
            state.documents.push(cloneValue(doc));
        }
    });

    const defaultSortidaNames = new Set(state.sortides.map((item) => item.nom));
    defaultData.sortides.forEach((sortida) => {
        if (!defaultSortidaNames.has(sortida.nom)) {
            state.sortides.push(cloneValue(sortida));
        }
    });

    const defaultBestiaNames = new Set((state.bestiari || []).map((item) => item.nom));
    defaultData.bestiari.forEach((bestia) => {
        if (!defaultBestiaNames.has(bestia.nom)) {
            state.bestiari.push(cloneValue(bestia));
        }
    });
}



function setSyncStatus(mode, message) {
    syncStatus = { mode, message };
    updateSyncStatus();
}

function updateSyncStatus() {
    const element = document.getElementById("sync-status");
    if (!element) return;
    element.className = `sync-status ${syncStatus.mode}`;
    element.innerText = syncStatus.message;
    element.title = syncStatus.message;
}

function updateAuthStatus() {
    const buttonElement = document.getElementById("auth-action-btn");
    if (!buttonElement) return;

    if (isFirebaseAuthenticated()) {
        const label = authState.user?.email || authState.user?.username || "Connectat";
        buttonElement.innerText = "Sortir";
        buttonElement.title = `Sessio: ${label}`;
    } else {
        buttonElement.innerText = "Sessio";
        buttonElement.title = "Iniciar sessio Firebase";
    }
}

function getPocketBaseHeaders(extra = {}) {
    const headers = { 
        ...extra,
        "Content-Type": "application/json"
    };
    
    // Usar token de autenticación si está disponible
    if (authState.token) {
        headers.Authorization = `Bearer ${authState.token}`;
    }
    
    return headers;
}

async function fetchPocketBaseRecord() {
    // Solo autenticar si useAuth está habilitado
    if (PB_CONFIG.useAuth) {
        try {
            // Autenticar como admin para asegurar permisos
            const authResponse = await fetch(
                buildPocketBaseUrl('/api/admins/auth-with-password'),
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        identity: PB_ADMIN_EMAIL,
                        password: PB_ADMIN_PASSWORD
                    })
                }
            );
            
            if (authResponse.ok) {
                const authData = await authResponse.json();
                authState.token = authData.token;
                saveAuthState();
            }
        } catch (error) {
            console.warn("No se pudo autenticar como admin:", error);
        }
    }
    
    const filter = encodeURIComponent(`${PB_CONFIG.keyField}="${STORAGE_KEY}"`);
    const headers = PB_CONFIG.useAuth ? getPocketBaseHeaders() : {};
    const response = await fetch(
        buildPocketBaseUrl(`/api/collections/${PB_CONFIG.collection}/records?filter=${filter}&perPage=1`),
        {
            headers: headers
        }
    );
    
    if (!response.ok) {
        throw new Error(`PocketBase list failed: ${response.status}`);
    }
    
    const payload = await response.json();
    return payload.items?.[0] || null;
}

async function persistStateToPocketBase() {
    if (!PB_CONFIG.enabled || remoteSyncInProgress) return;
    remoteSyncInProgress = true;
    setSyncStatus("syncing", "Sincronitzant...");

    try {
        const existing = await fetchPocketBaseRecord();
        const body = {
            [PB_CONFIG.keyField]: STORAGE_KEY,
            [PB_CONFIG.dataField]: JSON.stringify(state)  // Convertir a JSON string
        };

        const targetUrl = existing
            ? buildPocketBaseUrl(`/api/collections/${PB_CONFIG.collection}/records/${existing.id}`)
            : buildPocketBaseUrl(`/api/collections/${PB_CONFIG.collection}/records`);

        const method = existing ? "PATCH" : "POST";
        const headers = PB_CONFIG.useAuth ? getPocketBaseHeaders({
            "Content-Type": "application/json"
        }) : {
            "Content-Type": "application/json"
        };
        
        const response = await fetch(targetUrl, {
            method,
            headers: headers,
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            throw new Error(`PocketBase save failed: ${response.status}`);
        }
        
        const result = await response.json();
        setSyncStatus("ok", "Sincronitzat");
        
        // Usar el timestamp del servidor para evitar bucles
        if (result.updated) {
            const serverTime = new Date(result.updated).getTime();
            localStorage.setItem('lastRemoteUpdate', serverTime);
            localStorage.setItem('lastLocalSave', serverTime); // Marcar como guardado por este dispositivo
        }
    } catch (error) {
        console.warn("PocketBase save fallback to localStorage only:", error);
        setSyncStatus("error", `Error PB: ${error.message}`);
    } finally {
        remoteSyncInProgress = false;
    }
}

// Sistema de sincronización en tiempo real con WebSocket
function connectWebSocket() {
    if (!PB_CONFIG.enabled) return;
    
    try {
        // PocketBase no tiene WebSocket nativo, pero podemos usar el sistema de suscripciones
        // Por ahora, usaremos polling optimizado con notificaciones visuales
        console.log("Sistema de sincronización optimizado iniciado");
    } catch (error) {
        console.error("Error conectando WebSocket:", error);
    }
}

async function checkRemoteChanges() {
    if (!PB_CONFIG.enabled || remoteSyncInProgress) return;
    
    try {
        const record = await fetchPocketBaseRecord();
        if (!record) return;
        
        let remoteData = record[PB_CONFIG.dataField];
        
        // Parsear si viene como string JSON
        if (typeof remoteData === "string") {
            try {
                remoteData = JSON.parse(remoteData);
            } catch (parseError) {
                console.error("Error parseando datos remotos:", parseError);
                return;
            }
        }
        
        const lastRemoteUpdate = record.updated;
        const lastLocalUpdate = localStorage.getItem('lastRemoteUpdate');
        
        // Si hay cambios remotos más recientes que la última actualización local
        // Añadir un margen de 1 segundo para evitar bucles
        const remoteTime = new Date(lastRemoteUpdate).getTime();
        const localTime = lastLocalUpdate ? parseInt(lastLocalUpdate) : 0;
        
        if (lastRemoteUpdate && (remoteTime > localTime + 1000)) {
            console.log("🔄 Detectados cambios remotos, actualizando estado local...");
            
            // Actualizar estado local con datos remotos
            Object.assign(state, remoteData);
            normalizeState();
            renderAll();
            
            localStorage.setItem('lastRemoteUpdate', remoteTime);
            setSyncStatus("updated", "Actualitzat");
            
            // Mostrar notificación de actualización más visible
            showToast("🔄 Dades actualitzades des d'un altre dispositiu", "info");
            
            // Sonido de notificación (si el navegador lo permite)
            try {
                if (Notification.permission === "granted") {
                    new Notification("Actualización La Pigota", {
                        body: "Cambios sincronizados desde otro dispositivo",
                        icon: "https://cdn-icons-png.flaticon.com/512/426/426833.png"
                    });
                }
            } catch (e) {
                // El navegador no soporta notificaciones o están bloqueadas
            }
            
            // Volver a estado online después de unos segundos
            setTimeout(() => {
                setSyncStatus("ok", "Sincronitzat");
            }, 2000);
        }
    } catch (error) {
        console.error("Error verificando cambios remotos:", error);
    }
}

function startRealtimeSync() {
    if (!PB_CONFIG.enabled) return;
    
    // Iniciar polling para verificar cambios
    if (realtimeSyncTimer) {
        clearInterval(realtimeSyncTimer);
    }
    
    realtimeSyncTimer = setInterval(() => {
        checkRemoteChanges();
    }, REALTIME_SYNC_INTERVAL);
    
    console.log(`🔄 Sincronización en tiempo real iniciada (polling cada ${REALTIME_SYNC_INTERVAL/1000}s)`);
    console.log("📱 La aplicación detectará cambios de otros dispositivos automáticamente");
}

function stopRealtimeSync() {
    if (realtimeSyncTimer) {
        clearInterval(realtimeSyncTimer);
        realtimeSyncTimer = null;
        console.log("Sincronización en tiempo real detenida");
    }
}

async function loginPocketBase(email, password) {
    const response = await fetch(
        buildPocketBaseUrl(`/api/collections/${PB_CONFIG.authCollection}/auth-with-password`),
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                identity: email,
                password
            })
        }
    );

    if (!response.ok) {
        throw new Error(`Login failed: ${response.status}`);
    }

    const payload = await response.json();
    authState = {
        token: payload.token,
        user: payload.record || null
    };
    saveAuthState();
    setSyncStatus("syncing", "Sessio iniciada");
    
    // Iniciar sincronización en tiempo real
    startRealtimeSync();
}

function logoutPocketBase() {
    authState = { token: "", user: null };
    saveAuthState();
    setSyncStatus("offline", "Local");
    
    // Detener sincronización en tiempo real
    stopRealtimeSync();
}

async function hydrateStateFromPocketBase() {
    if (!PB_CONFIG.enabled) return;
    setSyncStatus("syncing", "Connectant PB...");

    try {
        const record = await fetchPocketBaseRecord();
        const remoteData = record?.[PB_CONFIG.dataField];
        
        // Si los datos vienen como string JSON, parsearlos
        if (typeof remoteData === "string") {
            try {
                const parsedData = JSON.parse(remoteData);
                if (!parsedData || typeof parsedData !== "object") {
                    setSyncStatus("offline", "PB buit, pendent de pujar");
                    await persistStateToPocketBase();
                    return;
                }
                state = { ...structuredClone(defaultData), ...parsedData };
            } catch (parseError) {
                console.error("Error parseando datos remotos:", parseError);
                setSyncStatus("offline", "PB buit, pendent de pujar");
                await persistStateToPocketBase();
                return;
            }
        } else if (!remoteData || typeof remoteData !== "object") {
            setSyncStatus("offline", "PB buit, pendent de pujar");
            await persistStateToPocketBase();
            return;
        } else {
            state = { ...structuredClone(defaultData), ...remoteData };
        }

        normalizeState();
        normalizeState();
        renderAll({ persist: false });
        setSyncStatus("ok", "Sincronitzat");
        
        // Guardar timestamp de actualización remota
        if (record.updated) {
            localStorage.setItem('lastRemoteUpdate', record.updated);
        }
        
        // Iniciar sincronización en tiempo real
        startRealtimeSync();
    } catch (error) {
        console.warn("PocketBase load fallback to localStorage only:", error);
        setSyncStatus("error", `Error PB: ${error.message}`);
    }
}

let currentJuntaSubTab = "junta-membres";
let calendarViewDate = new Date(); // Inicializa con la fecha actual

function showTab(tabId) {
    if (tabId === "tab-junta" && !juntaAuthenticated) {
        openJuntaAuthModal();
        return;
    }
    if (tabId === "tab-vestuari" && !vestuariAuthenticated) {
        openVestuariAuthModal();
        return;
    }
    document.querySelectorAll(".tab-content").forEach((tab) => tab.classList.remove("active"));
    document.querySelectorAll(".nav-item").forEach((button) => button.classList.remove("active"));
    document.getElementById(tabId)?.classList.add("active");
    const btnId = "btn-" + tabId.replace("tab-", "");
    document.getElementById(btnId)?.classList.add("active");

    if (tabId === "tab-junta") {
        showJuntaSubTab(currentJuntaSubTab);
    }
}

function showJuntaSubTab(subTabId) {
    currentJuntaSubTab = subTabId;
    document.querySelectorAll(".junta-subcontent").forEach((panel) => panel.classList.remove("active"));
    document.querySelectorAll(".junta-subnav-item").forEach((button) => button.classList.remove("active"));
    document.getElementById(subTabId)?.classList.add("active");
    document.getElementById("btn-" + subTabId)?.classList.add("active");
    
    // Inicializar mapa cuando se accede a bestiari
    if (subTabId === "junta-bestiari") {
        setTimeout(() => {
            inicialitzarMapa();
        }, 100);
    }
}

function toggleModal(id) {
    const modal = document.getElementById(id);
    modal.style.display = modal.style.display === "flex" ? "none" : "flex";
}

function renderAll(options = {}) {
    try {
        const { persist = true } = options;
        renderDashboard();
        renderJunta();
        renderDocumentacio();
        renderReunions();
        renderTasques();
        renderSortides();
        renderFormulari();
        renderRespostesForm();
        renderPiro();
        renderVestuari();
        renderTabals();
        renderBestiari();
        renderExtras();
        renderExtrasJunta();
        updateExtrasNav();
        // Inicializar calendario de Tabals si estamos en esa pestaña
        const tabalsTab = document.getElementById('tab-tabals');
        if (tabalsTab && tabalsTab.classList.contains('active')) {
            renderCalendar();
            renderAssajosList();
        }
        if (persist) saveState();
    } catch (error) {
        console.error("Error en renderAll:", error);
    }
}

function showToast(message, type = "info") {
    const container = document.getElementById("toast-container");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    window.setTimeout(() => {
        toast.classList.add("toast-out");
        window.setTimeout(() => toast.remove(), 280);
    }, 3200);
}

function confirmDelete(label) {
    return window.confirm(`Segur que vols eliminar "${label}"? Aquesta accio no es pot desfer.`);
}

function renderDashboard() {
    const tasquesObertes = state.tasques.filter((task) => task.estat !== "feta");
    const assajosMes = state.assajos.filter(a => {
        const assaigDate = new Date(a.data);
        const now = new Date();
        return assaigDate.getMonth() === now.getMonth() && assaigDate.getFullYear() === now.getFullYear();
    }).length;
    const prioritariesCount = state.tasques.filter((task) => task.prioritat === "alta" && task.estat !== "feta").length;

    document.getElementById("dashboard-tareas-abiertas").innerText = tasquesObertes.length;
    document.getElementById("metric-sortides").innerText = state.sortides.length;
    document.getElementById("metric-tabalers").innerText = assajosMes;
    document.getElementById("metric-piro").innerText = state.sortides.filter(s => Object.values(s.piroUsada || {}).some(v => v > 0)).length;
    document.getElementById("metric-prioritats").innerText = prioritariesCount;

    document.getElementById("dashboard-resumen").innerText =
        `La junta te ${tasquesObertes.length} tasques actives, ${state.sortides.length} sortides en seguiment i ${assajosMes} assajos aquest mes.`;
}

function renderJunta() {
    document.getElementById("lista-junta").innerHTML = state.junta
        .map(
            (person, index) => `
                <article class="person-card">
                    <h3>${person.carrec}</h3>
                    <div class="meta-line">${person.nom}</div>
                    <ul>
                        ${person.funcions.map((task) => `<li>${task}</li>`).join("")}
                    </ul>
                    <div class="actions-row">
                        <button onclick="editarJunta(${index})">Editar</button>
                        <button onclick="eliminarJunta(${index})">Eliminar</button>
                    </div>
                </article>
            `
        )
        .join("");
}

function createExtraId() {
    return `extra-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function findExtra(extraId) {
    return state.extras.find((extra) => extra.id === extraId);
}

function findExtraParticipant(extra, participantId) {
    return extra?.participants.find((participant) => participant.id === participantId);
}

function updateExtrasNav() {
    const navButton = document.getElementById("btn-extras");
    const hasExtras = state.extras.length > 0;
    if (navButton) {
        navButton.style.display = hasExtras ? "" : "none";
    }
    const extrasTab = document.getElementById("tab-extras");
    if (!hasExtras && extrasTab && extrasTab.classList.contains("active")) {
        showTab("tab-sortides");
    }
}

function extraAssignedNumbers(extra) {
    return new Set(extra.participants.map((participant) => participant.assignat).filter(Boolean));
}

function freeExtraNumbers(extra) {
    const used = extraAssignedNumbers(extra);
    const free = [];
    for (let number = 1; number <= extra.maximNumeros; number += 1) {
        if (!used.has(number)) free.push(number);
    }
    return free;
}

function assignExtraParticipantNumber(extra, participant) {
    const free = freeExtraNumbers(extra);
    if (!free.length) {
        showToast("No queden numeros lliures", "error");
        return false;
    }
    participant.assignat = free[Math.floor(Math.random() * free.length)];
    extra.sortejat = true;
    return true;
}

function renderExtras() {
    const container = document.getElementById("lista-extras");
    if (!container) return;
    if (!state.extras.length) {
        container.innerHTML = '<p class="small-text">No hi ha extras creats per la junta.</p>';
        return;
    }
    container.innerHTML = state.extras.map((extra) => {
        const participants = [...extra.participants].sort((a, b) =>
            (a.assignat ?? Number.MAX_SAFE_INTEGER) - (b.assignat ?? Number.MAX_SAFE_INTEGER)
            || a.nom.localeCompare(b.nom, "ca")
        );
        const list = participants.length
            ? `<ul class="clean-list">${participants.map((participant) => `
                <li>
                    <strong>${escapeHtml(participant.nom)}</strong>
                    ${participant.preferit ? ` · vol el ${participant.preferit}` : ""}
                    ${extra.sortejat && participant.assignat ? ` · <span class="extra-numero">${participant.assignat}</span>` : ""}
                </li>`).join("")}</ul>`
            : '<p class="small-text">Encara no hi ha participants apuntats.</p>';
        const joinForm = extra.tancat ? "" : `
            <form class="extra-join-form" onsubmit="return afegirMeExtra(event, '${extra.id}')">
                <input type="text" list="membres-colla-list" placeholder="El teu nom" required>
                <input type="number" min="1" max="${extra.maximNumeros}" step="1" placeholder="Núm. que vols" required>
                <button type="submit">Apuntar-me</button>
            </form>`;
        return `
            <article class="person-card">
                <div class="section-title">
                    <h3>${escapeHtml(extra.titol)}</h3>
                    ${extra.tancat ? '<span class="badge baixa">Tancat</span>' : ""}
                </div>
                ${extra.descripcio ? `<p>${escapeHtml(extra.descripcio)}</p>` : ""}
                <div class="meta-line">${participants.length} participants · números de l'1 al ${extra.maximNumeros}${extra.sortejat ? " · sortegi fet" : ""}</div>
                ${list}
                ${joinForm}
            </article>
        `;
    }).join("");
}

function renderExtrasJunta() {
    const container = document.getElementById("lista-extras-junta");
    if (!container) return;
    if (!state.extras.length) {
        container.innerHTML = '<p class="small-text">No hi ha extras creats. Fes clic a + per crear-ne un.</p>';
        return;
    }
    container.innerHTML = state.extras.map((extra) => {
        const assignedCount = extra.participants.filter((participant) => participant.assignat).length;
        const freeCount = freeExtraNumbers(extra).length;
        const rows = extra.participants.length
            ? extra.participants.map((participant) => `
                <div class="extra-participant-row">
                    <span class="extra-nom">${escapeHtml(participant.nom)}</span>
                    <label class="extra-pref-label">Vol
                        <input type="number" min="1" max="${extra.maximNumeros}" step="1"
                            value="${participant.preferit ?? ""}" placeholder="—"
                            onchange="setExtraPreferit('${extra.id}', '${participant.id}', this.value)">
                    </label>
                    <span class="extra-numero">${participant.assignat ?? "—"}</span>
                    <span class="extra-row-actions">
                        ${!participant.assignat ? `<button type="button" onclick="assignExtraParticipant('${extra.id}', '${participant.id}')" title="Sortear número">Sortear</button>` : ""}
                        <button type="button" onclick="eliminarParticipantExtra('${extra.id}', '${participant.id}')" title="Eliminar participant">&times;</button>
                    </span>
                </div>`).join("")
            : '<p class="small-text">Encara no hi ha participants. Afegix-los a sota o edita l\'extra.</p>';
        return `
            <article class="person-card extra-card">
                <div class="section-title">
                    <h3>${escapeHtml(extra.titol)}</h3>
                    ${extra.tancat ? '<span class="badge baixa">Tancat</span>' : ""}
                    ${extra.sortejat ? '<span class="badge mitjana">Sortejat</span>' : ""}
                </div>
                ${extra.descripcio ? `<p>${escapeHtml(extra.descripcio)}</p>` : ""}
                <div class="meta-line">${extra.participants.length} participants · números de l'1 al ${extra.maximNumeros} · ${assignedCount} assignats · ${freeCount} lliures</div>
                ${rows}
                <form class="extra-add-form" onsubmit="return afegirParticipantExtra(event, '${extra.id}')">
                    <input type="text" list="membres-colla-list" placeholder="Afegir participant" required>
                    <button type="submit" title="Afegir participant">+</button>
                </form>
                <div class="actions-row">
                    <button onclick="sortearExtra('${extra.id}', ${extra.sortejat})">${extra.sortejat ? "Tornar a sortear" : "Fer el sortegi"}</button>
                    <button onclick="toggleExtraTancat('${extra.id}')">${extra.tancat ? "Reobrir" : "Tancar"}</button>
                    <button onclick="editarExtra('${extra.id}')">Editar</button>
                    <button onclick="eliminarExtra('${extra.id}')">Eliminar</button>
                </div>
            </article>
        `;
    }).join("");
}

function openExtraModal() {
    document.getElementById("modal-extra-title").innerText = "Nou extra";
    document.getElementById("form-extra").reset();
    document.getElementById("e-index").value = "";
    toggleModal("modal-extra");
}

function editarExtra(extraId) {
    const extra = findExtra(extraId);
    if (!extra) return;
    document.getElementById("modal-extra-title").innerText = "Editar extra";
    document.getElementById("e-index").value = extra.id;
    document.getElementById("e-titol").value = extra.titol;
    document.getElementById("e-descripcio").value = extra.descripcio;
    document.getElementById("e-maxim").value = extra.maximNumeros;
    document.getElementById("e-participants").value = extra.participants.map((participant) => participant.nom).join("\n");
    toggleModal("modal-extra");
}

function eliminarExtra(extraId) {
    const index = state.extras.findIndex((extra) => extra.id === extraId);
    if (index === -1 || !confirmDelete(state.extras[index].titol)) return;
    state.extras.splice(index, 1);
    renderAll();
}

function afegirParticipantExtra(event, extraId) {
    event.preventDefault();
    const extra = findExtra(extraId);
    if (!extra) return false;
    const input = event.target.querySelector("input");
    const nom = input.value.trim();
    if (!nom) return false;
    addMemberIfMissing(nom);
    extra.participants.push({ id: createExtraId(), nom, preferit: null, assignat: null });
    renderAll();
    return false;
}

function afegirMeExtra(event, extraId) {
    event.preventDefault();
    const extra = findExtra(extraId);
    if (!extra || extra.tancat) return false;
    const inputs = event.target.querySelectorAll("input");
    const nom = inputs[0].value.trim();
    const number = Number(inputs[1].value);
    if (!nom) return false;
    if (!Number.isInteger(number) || number < 1 || number > extra.maximNumeros) {
        showToast(`El número ha d'estar entre 1 i ${extra.maximNumeros}`, "error");
        return false;
    }
    addMemberIfMissing(nom);
    let participant = extra.participants.find(
        (item) => item.nom.toLocaleLowerCase("ca") === nom.toLocaleLowerCase("ca")
    );
    if (!participant) {
        participant = { id: createExtraId(), nom, preferit: null, assignat: null };
        extra.participants.push(participant);
    }
    participant.preferit = number;
    if (extra.sortejat && !participant.assignat) {
        assignExtraParticipantNumber(extra, participant);
    }
    event.target.reset();
    renderAll();
    showToast(`Apuntat a ${extra.titol}`, "success");
    return false;
}

function eliminarParticipantExtra(extraId, participantId) {
    const extra = findExtra(extraId);
    const participant = findExtraParticipant(extra, participantId);
    if (!participant || !confirmDelete(participant.nom)) return;
    extra.participants = extra.participants.filter((item) => item.id !== participantId);
    renderAll();
}

function setExtraPreferit(extraId, participantId, value) {
    const extra = findExtra(extraId);
    const participant = findExtraParticipant(extra, participantId);
    if (!participant) return;
    const number = Number(value);
    if (value === "" || value === null) {
        participant.preferit = null;
    } else if (Number.isInteger(number) && number >= 1 && number <= extra.maximNumeros) {
        participant.preferit = number;
    } else {
        showToast(`El número preferit ha d'estar entre 1 i ${extra.maximNumeros}`, "error");
        renderExtrasJunta();
        return;
    }
    renderAll();
}

function assignExtraParticipant(extraId, participantId) {
    const extra = findExtra(extraId);
    const participant = findExtraParticipant(extra, participantId);
    if (!participant) return;
    if (assignExtraParticipantNumber(extra, participant)) {
        renderAll();
    }
}

function sortearExtra(extraId, reiniciar) {
    const extra = findExtra(extraId);
    if (!extra || !extra.participants.length) {
        showToast("Cal afegir participants abans de sortear", "error");
        return;
    }
    if (reiniciar) {
        extra.participants.forEach((participant) => { participant.assignat = null; });
    }
    extra.participants.forEach((participant) => {
        if (reiniciar || !participant.assignat) {
            const free = freeExtraNumbers(extra);
            if (free.length) {
                participant.assignat = free[Math.floor(Math.random() * free.length)];
            }
        }
    });
    extra.sortejat = extra.participants.some((participant) => participant.assignat);
    renderAll();
    showToast(extra.sortejat ? "Sortegi fet" : "No s'ha pogut fer el sortegi", extra.sortejat ? "success" : "error");
}

function toggleExtraTancat(extraId) {
    const extra = findExtra(extraId);
    if (!extra) return;
    extra.tancat = !extra.tancat;
    renderAll();
}

function renderDocumentacio() {
    const renderDocumentCard = (doc, actualIndex, archived = false) => `
        <article class="timeline-card">
            <h3>${doc.titol}</h3>
            <div class="meta-line">${doc.categoria} · ${formatDate(doc.data)}</div>
            <p>${doc.descripcio}</p>
            ${doc.nomArxiu ? `
                <div class="file-attachment">
                    <i class="fas fa-file"></i>
                    <a href="${doc.contingutArxiu}" download="${doc.nomArxiu}" class="file-link">${doc.nomArxiu}</a>
                    <button onclick="eliminarArxiuDocument(${actualIndex})" class="btn-delete-file" title="Eliminar arxiu">
                        <i class="fas fa-times"></i>
                    </button>
                </div>
            ` : ''}
            <div class="actions-row">
                <button onclick="editarDocument(${actualIndex})">Editar</button>
                <button onclick="${archived ? `desarxivarDocument(${actualIndex})` : `arxivarDocument(${actualIndex})`}">${archived ? "Desarxivar" : "Arxivar"}</button>
                <button onclick="eliminarDocument(${actualIndex})">Eliminar</button>
            </div>
        </article>
    `;

    const activeDocs = state.documents.filter((doc) => !doc.arxivada);
    const archivedDocs = state.documents.filter((doc) => doc.arxivada);

    document.getElementById("lista-documents").innerHTML = activeDocs.length
        ? activeDocs.map((doc, i) => renderDocumentCard(doc, state.documents.indexOf(doc), false)).join("")
        : '<p class="small-text">No hi ha documents actius.</p>';

    document.getElementById("lista-documents-arxivats").innerHTML = archivedDocs.length
        ? archivedDocs.map((doc, i) => renderDocumentCard(doc, state.documents.indexOf(doc), true)).join("")
        : '<p class="small-text">No hi ha documents arxivats.</p>';
}

function renderReunions() {
    document.getElementById("lista-agenda-base").innerHTML = `
        <div class="board-card">
            <div class="text-block">${formatTextBlock(state.agendaBase)}</div>
        </div>
    `;

    const renderMeetingCard = (meeting, actualIndex, archived = false) => `
        <article class="timeline-card">
            <h3>${meeting.titol}</h3>
            <div class="meta-line">${formatDate(meeting.data)}</div>
            <p>${meeting.acords}</p>
            ${meeting.acta ? `<div class="board-card compact"><strong>Acta</strong><div class="text-block">${formatTextBlock(meeting.acta)}</div></div>` : ""}
            <div class="actions-row">
                <button onclick="editarReunio(${actualIndex})">Editar</button>
                <button onclick="${archived ? `desarxivarReunio(${actualIndex})` : `arxivarReunio(${actualIndex})`}">${archived ? "Desarxivar" : "Arxivar"}</button>
                <button onclick="eliminarReunio(${actualIndex})">Eliminar</button>
            </div>
        </article>
    `;

    document.getElementById("lista-reunions").innerHTML = [...state.reunions]
        .filter((meeting) => !meeting.arxivada)
        .sort((a, b) => b.data.localeCompare(a.data))
        .map((meeting) => {
            const actualIndex = state.reunions.indexOf(meeting);
            return renderMeetingCard(meeting, actualIndex, false);
        })
        .join("");

    document.getElementById("lista-reunions-arxivades").innerHTML = [...state.reunions]
        .filter((meeting) => meeting.arxivada)
        .sort((a, b) => b.data.localeCompare(a.data))
        .map((meeting) => {
            const actualIndex = state.reunions.indexOf(meeting);
            return renderMeetingCard(meeting, actualIndex, true);
        })
        .join("") || `<div class="info-card compact"><p>No hi ha reunions arxivades.</p></div>`;
}

function renderTasques() {
    document.getElementById("lista-tasques").innerHTML = state.tasques
        .map(
            (task, index) => `
                <article class="board-card">
                    <h3>${task.titol}</h3>
                    <div class="priority-bar">
                        <span class="badge ${task.prioritat}">${task.prioritat}</span>
                        <span class="badge ${task.estat}">${task.estat}</span>
                    </div>
                    <p>${task.detall || "Sense detall afegit."}</p>
                    <div class="meta-line">Responsable: ${task.responsable || "Sense assignar"}</div>
                    <div class="actions-row">
                        <button onclick="editarTasca(${index})">Editar</button>
                        <button onclick="cambiarEstatTasca(${index})">${task.estat === "feta" ? "Reobrir" : "Marcar feta"}</button>
                        <button onclick="eliminarTasca(${index})">Eliminar</button>
                    </div>
                </article>
            `
        )
        .join("");
}

function renderSortides() {
    try {
        const select = document.getElementById("sortida-gestio-select");
        const currentSortidaIndex = select?.value ?? "";
        const calendarioContainer = document.getElementById("calendari-sortides");

        if (calendarioContainer) {
            calendarioContainer.innerHTML = renderCalendarioSortides();
        }

        if (select) {
            const currentValue = select.value;
            select.innerHTML = `<option value="">Selecciona una sortida</option>${state.sortides
                .map((trip, index) => `<option value="${index}">${trip.nom} · ${formatDate(trip.data)}</option>`)
                .join("")}`;
            if (currentValue !== "" && state.sortides[currentValue]) {
                select.value = currentValue;
            } else if (currentValue === "" && state.sortides.length === 1) {
                select.value = "0";
            }
        }

        renderGestioSortida();
    } catch (error) {
        console.error("Error en renderSortides:", error);
    }
}

function renderCalendarioSortides() {
    const currentYear = calendarViewDate.getFullYear();
    const currentMonth = calendarViewDate.getMonth();
    const now = new Date();
    
    const firstDay = new Date(currentYear, currentMonth, 1);
    const lastDay = new Date(currentYear, currentMonth + 1, 0);
    const startDay = (firstDay.getDay() + 6) % 7; // Convertir a semana que empieza en lunes.
    const totalDays = lastDay.getDate();
    
    const daysInMonth = [];
    // Alinear el primer día con la semana que empieza en lunes.
    for (let i = 0; i < startDay; i++) {
        daysInMonth.push(null);
    }
    for (let i = 1; i <= totalDays; i++) {
        daysInMonth.push(i);
    }
    
    const monthNames = ["Gener", "Febrer", "Març", "Abril", "Maig", "Juny", 
                        "Juliol", "Agost", "Setembre", "Octubre", "Novembre", "Desembre"];
    
    const monthSortides = state.sortides.filter(trip => {
        if (!trip.data) return false;
        const tripDate = new Date(trip.data + 'T12:00:00'); // Forzar mediodía para evitar problemas de zona horaria
        return tripDate.getMonth() === currentMonth && tripDate.getFullYear() === currentYear;
    });
    
    let calendarHTML = `
        <div class="calendar-container">
            <div class="calendar-header">
                <button class="btn-calendar-nav" onclick="changeCalendarMonth(-1)">&lt;</button>
                <h3>${monthNames[currentMonth]} ${currentYear}</h3>
                <button class="btn-calendar-nav" onclick="changeCalendarMonth(1)">&gt;</button>
            </div>
            <div class="calendar-grid">
                <div class="calendar-day-header">L</div>
                <div class="calendar-day-header">M</div>
                <div class="calendar-day-header">X</div>
                <div class="calendar-day-header">J</div>
                <div class="calendar-day-header">V</div>
                <div class="calendar-day-header">S</div>
                <div class="calendar-day-header">D</div>
    `;
    
    daysInMonth.forEach(day => {
        if (day === null) {
            calendarHTML += `<div class="calendar-day empty"></div>`;
        } else {
            const daySortides = monthSortides.filter(trip => {
                const tripDate = new Date(trip.data + 'T12:00:00');
                return tripDate.getDate() === day;
            });
            
            const hasSortida = daySortides.length > 0;
            const isToday = day === now.getDate() && currentMonth === now.getMonth() && currentYear === now.getFullYear();
            
            calendarHTML += `
                <div class="calendar-day ${hasSortida ? 'has-event' : ''} ${isToday ? 'today' : ''}">
                    <span class="day-number">${day}</span>
                    ${hasSortida ? `
                        <div class="event-dots">
                            ${daySortides.map(trip => `<div class="event-dot" title="${trip.nom}"></div>`).join('')}
                        </div>
                    ` : ''}
                </div>
            `;
        }
    });
    
    calendarHTML += `
            </div>
            ${monthSortides.length > 0 ? `
                <div class="calendar-events">
                    <h4>Sortides aquest mes:</h4>
                    ${monthSortides.map(trip => `
                        <div class="calendar-event-item">
                            <strong>${formatDate(trip.data)}</strong> - ${trip.nom} (${trip.lloc})
                        </div>
                    `).join('')}
                </div>
            ` : '<p class="small-text">No hi ha sortides aquest mes.</p>'}
        </div>
    `;
    
    return calendarHTML;
}

function changeCalendarMonth(delta) {
    calendarViewDate.setMonth(calendarViewDate.getMonth() + delta);
    const calendarioContainer = document.getElementById("calendari-sortides");
    if (calendarioContainer) {
        calendarioContainer.innerHTML = renderCalendarioSortides();
    }
}

function renderGestioSortida() {
    try {
        const index = document.getElementById("sortida-gestio-select")?.value;
        const resumContainer = document.getElementById("resum-assistencia-sortida");
        const listContainer = document.getElementById("lista-assistencia-sortida");

        if (!index && index !== "0") {
            if (resumContainer) resumContainer.innerHTML = "";
            if (listContainer) listContainer.innerHTML = "";
            return;
        }

        const trip = state.sortides[index];
        const counts = {
            si: trip.assistencia.reduce((sum, item) => sum + countAdultAttendees(item), 0),
            no: trip.assistencia.filter((item) => item.resposta === "no").length,
            potser: trip.assistencia.filter((item) => item.resposta === "potser").length,
            nens: trip.assistencia.reduce((sum, item) => sum + countChildAttendees(item), 0)
        };
        const nomsSi = trip.assistencia.filter((item) => item.resposta === "si")
            .flatMap((item) => [item.nom, ...(item.adultAcompanyants || [])].filter(Boolean));
        const nomsPotser = trip.assistencia.filter((item) => item.resposta === "potser").map((item) => item.nom);

        if (resumContainer) {
            resumContainer.innerHTML = `
                <div class="priority-bar">
                    <span class="badge baixa">Adults: ${counts.si}</span>
                    <span class="badge alta">No: ${counts.no}</span>
                    <span class="badge mitjana">No ho se: ${counts.potser}</span>
                    <span class="badge oberta">Nens: ${counts.nens}</span>
                </div>
                <div class="board-card compact">
                    <p><strong>Venen confirmats:</strong> ${nomsSi.length ? nomsSi.join(", ") : "Ningu encara."}</p>
                    <p><strong>Per confirmar:</strong> ${nomsPotser.length ? nomsPotser.join(", ") : "Cap persona pendent."}</p>
                </div>
            `;
        }

        if (listContainer) {
            listContainer.innerHTML = trip.assistencia
                .map(
                    (item) => `
                        <article class="board-card">
                            <h3>${item.nom}</h3>
                            <div class="priority-bar">
                                <span class="badge ${item.resposta === "si" ? "baixa" : item.resposta === "no" ? "alta" : "mitjana"}">${getResponseLabel(item)}</span>
                                <span class="badge oberta">Adults: ${countAdultAttendees(item)}</span>
                                <span class="badge oberta">Nens: ${countChildAttendees(item)}</span>
                            </div>
                            <p><strong>Adults acompanyants:</strong> ${(item.adultAcompanyants || []).join(", ") || "Cap"}</p>
                            <p><strong>Qui ve amb tu de petits?:</strong> ${(item.acompanyants || []).join(", ") || "No s'han indicat noms"}</p>
                            ${renderExtraAnswers(item)}
                        </article>
                    `
                )
                .join("") || `<p class="small-text">Encara no hi ha respostes per aquesta sortida.</p>`;
        }
    } catch (error) {
        console.error("Error en renderGestioSortida:", error);
    }
}

function renderFormulari() {
    try {
        const sortidaSelect = document.getElementById("formulari-sortida-select");
        const membresList = document.getElementById("membres-colla-list");
        if (!sortidaSelect || !membresList) return;

        const currentSortida = sortidaSelect.value;
        sortidaSelect.innerHTML = `<option value="">Selecciona una sortida</option>${state.sortides
            .map((trip, index) => `<option value="${index}">${trip.nom} · ${formatDate(trip.data)}</option>`)
            .join("")}`;
        if (currentSortida !== "" && state.sortides[currentSortida]) {
            sortidaSelect.value = currentSortida;
        }

        membresList.innerHTML = state.membresColla
            .map((name) => `<option value="${name}"></option>`)
            .join("");

        renderFormFields("form", "campos-formulari", state.formulariPreguntes);
        
        const camposRFormAdmin = document.getElementById("campos-r-form-admin");
        if (camposRFormAdmin) {
            renderFormFields("rf", "campos-r-form-admin", state.formulariPreguntes);
        }
    } catch (error) {
        console.error("Error en renderFormulari:", error);
    }
}

function getQuestion(id) {
    return state.formulariPreguntes.find((question) => question.id === id) || { text: id };
}

function getExtraFormQuestions() {
    return state.formulariPreguntes.filter(
        (question) => !["nom", "resposta", "nens", "menjar", "notes", "acompanyants"].includes(question.id)
    );
}

function renderFormFields(prefix, containerId, questions, values = {}) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = questions.map((question) => renderFormField(prefix, question, values)).join("");
}

function renderFormField(prefix, question, values = {}) {
    const inputId = `${prefix}-${question.id}`;
    const value = values[question.id] || "";
    const required = question.requerida ? "required" : "";
    const label = `<label for="${inputId}">${question.text}</label>`;

    if (question.tipus === "nom") {
        const adultCompanions = prefix === "form" ? [
            '<div id="form-adult-acompanyants-list" class="companion-list"></div>',
            '<button type="button" class="btn-secondary btn-small companion-add" onclick="addSortidaAdultField()">+1 Afegir adult</button>',
            '<p class="small-text">Cada acompanyant compta com un adult addicional si respons «Sí vinc».</p>'
        ].join("") : "";
        return `${label}<input type="text" id="${inputId}" list="membres-colla-list" placeholder="Comenca a escriure el nom" value="${escapeAttr(value)}" ${required}>${adultCompanions}`;
    }
    if (question.tipus === "assistencia") {
        return `${label}<select id="${inputId}" ${required}>
            <option value="si" ${value === "si" ? "selected" : ""}>Si vinc</option>
            <option value="no" ${value === "no" ? "selected" : ""}>No vinc</option>
            <option value="potser" ${value === "potser" ? "selected" : ""}>No ho se encara</option>
        </select>`;
    }
    if (question.tipus === "numero") {
        return `${label}<input type="number" id="${inputId}" min="0" placeholder="0" value="${escapeAttr(value)}" ${required}>`;
    }
    if (question.tipus === "acompanyants") {
        return `${label}<div id="${prefix}-acompanyants-list" class="companion-list"></div>
            <button type="button" class="btn-secondary btn-small companion-add" onclick="addSortidaCompanionField('${prefix}')">+1 Afegir nen/a</button>
            <p class="small-text">Els noms ajuden a identificar qui ve; els nens es compten també amb la pregunta del nombre.</p>`;
    }
    if (question.tipus === "llarg") {
        return `${label}<textarea id="${inputId}" placeholder="Escriu la resposta" ${required}>${escapeHtml(value)}</textarea>`;
    }
    return `${label}<input type="text" id="${inputId}" placeholder="Escriu la resposta" value="${escapeAttr(value)}" ${required}>`;
}

function addSortidaCompanionField(prefix = "form") {
    const container = document.getElementById(`${prefix}-acompanyants-list`);
    if (!container) return;
    const row = document.createElement("div");
    row.className = "companion-input-row";
    row.innerHTML = `
        <input type="text" data-companion-name placeholder="Nom del nen o nena" aria-label="Nom del nen o nena">
        <button type="button" class="btn-secondary btn-small" aria-label="Treure nen o nena" title="Treure" onclick="this.parentElement.remove()">×</button>
    `;
    container.appendChild(row);
}

function addSortidaAdultField() {
    const container = document.getElementById("form-adult-acompanyants-list");
    if (!container) return;
    const row = document.createElement("div");
    row.className = "companion-input-row";
    row.innerHTML = `
        <input type="text" data-adult-companion-name placeholder="Nom de l'adult acompanyant" aria-label="Nom de l'adult acompanyant">
        <button type="button" class="btn-secondary btn-small" aria-label="Treure adult" title="Treure" onclick="this.parentElement.remove()">×</button>
    `;
    container.appendChild(row);
}

function renderPreguntesConfig() {
    const container = document.getElementById("lista-preguntes-formulari");
    if (!container) return;
    container.innerHTML = state.formulariPreguntes
        .map((question) => `
            <article class="question-config-row">
                <input type="text" value="${escapeAttr(question.text)}" onchange="actualitzarPreguntaFormulari('${question.id}', this.value)" ${question.fixa ? "disabled" : ""}>
                <span class="badge oberta">${question.tipus}</span>
                <button type="button" onclick="eliminarPreguntaFormulari('${question.id}')" ${question.fixa ? "disabled" : ""}>Eliminar</button>
            </article>
        `)
        .join("");
}

function renderExtraAnswers(item) {
    const answers = getExtraFormQuestions()
        .map((question) => {
            const value = item.extra?.[question.id];
            if (value === undefined || value === "") return "";
            const displayValue = Array.isArray(value) ? value.join(", ") : value;
            if (displayValue === undefined || displayValue === "") return "";
            return `<p><strong>${question.text}:</strong> ${displayValue}</p>`;
        })
        .filter(Boolean);
    return answers.join("");
}

function renderConfiguredAnswers(item) {
    return state.formulariPreguntes
        .filter((question) => question.id !== "nom")
        .map((question) => {
            const value = question.id in item ? item[question.id] : item.extra?.[question.id];
            const displayValue = Array.isArray(value) ? value.join(", ") : value;
            if (displayValue === undefined || displayValue === "") return "";
            return `<p><strong>${question.text}:</strong> ${displayValue}</p>`;
        })
        .filter(Boolean)
        .join("");
}

function getResponseLabel(item) {
    if (item.resposta === "si") return "Si vinc";
    if (item.resposta === "no") return "No vinc";
    return "No ho se encara";
}

function countAdultAttendees(item) {
    if (item.resposta !== "si") return 0;
    return 1 + (Array.isArray(item.adultAcompanyants) ? item.adultAcompanyants.filter(Boolean).length : 0);
}

function countChildAttendees(item) {
    const identifiedChildren = Array.isArray(item.acompanyants) ? item.acompanyants.filter(Boolean).length : 0;
    return item.resposta === "si" ? Math.max(Number(item.nens || 0), identifiedChildren) : 0;
}

function renderRespostesForm() {
    try {
        const configForm = document.getElementById("form-config-formulari");
        if (!configForm) return;

        renderPreguntesConfig();
        
        // Renderizar respuestas del formulario público
        const select = document.getElementById("respostes-form-sortida-select");
        const summary = document.getElementById("resum-respostes-form");
        const list = document.getElementById("lista-respostes-form");
        
        if (select) {
            const currentValue = select.value || "all";
            select.innerHTML = `<option value="all">Totes les sortides</option>${state.sortides
                .map((trip, index) => `<option value="${index}">${trip.nom} · ${formatDate(trip.data)}</option>`)
                .join("")}`;
            if (currentValue === "all") {
                select.value = "all";
            } else if (currentValue !== "" && state.sortides[currentValue]) {
                select.value = currentValue;
            } else {
                select.value = "all";
            }
        }
        
        if (!select || !summary || !list) return;

        const selectedValue = select.value;
        const responseGroups = selectedValue === "all"
            ? state.sortides.map((trip, index) => ({ trip, index }))
            : [{ trip: state.sortides[selectedValue], index: selectedValue }].filter((item) => item.trip);
        const allResponses = responseGroups.flatMap(({ trip, index }) =>
            trip.assistencia.map((item, participantIndex) => ({ trip, sortidaIndex: index, item, participantIndex }))
        );

        if (!allResponses.length) {
            summary.innerHTML = `<p class="small-text">Encara no hi ha respostes del formulari.</p>`;
            list.innerHTML = "";
            return;
        }

        const counts = {
            total: allResponses.length,
            si: allResponses.reduce((sum, { item }) => sum + countAdultAttendees(item), 0),
            no: allResponses.filter(({ item }) => item.resposta === "no").length,
            potser: allResponses.filter(({ item }) => item.resposta === "potser").length,
            nens: allResponses.reduce((sum, { item }) => sum + countChildAttendees(item), 0)
        };

        summary.innerHTML = `
            <div class="response-summary-grid">
                <span class="badge oberta">Respostes: ${counts.total}</span>
                <span class="badge baixa">Adults: ${counts.si}</span>
                <span class="badge alta">No: ${counts.no}</span>
                <span class="badge mitjana">Potser: ${counts.potser}</span>
                <span class="badge oberta">Nens: ${counts.nens}</span>
            </div>
        `;

        list.innerHTML = allResponses
            .map(({ trip, sortidaIndex, item, participantIndex }) => `
                <article class="board-card form-response-card">
                    <h3>${item.nom}</h3>
                    <div class="meta-line">${trip.nom} · ${formatDate(trip.data)}</div>
                    <div class="priority-bar">
                        <span class="badge ${item.resposta === "si" ? "baixa" : item.resposta === "no" ? "alta" : "mitjana"}">${getResponseLabel(item)}</span>
                        <span class="badge oberta">Adults: ${countAdultAttendees(item)}</span>
                        <span class="badge oberta">Nens: ${countChildAttendees(item)}</span>
                    </div>
                    ${(item.adultAcompanyants || []).length ? `<p><strong>Adults acompanyants (+1):</strong> ${item.adultAcompanyants.join(", ")}</p>` : ""}
                    ${renderConfiguredAnswers(item)}
                    <div class="actions-row">
                        <button onclick="editarRespostaForm(${sortidaIndex}, ${participantIndex})">Editar</button>
                        <button onclick="eliminarRespostaForm(${sortidaIndex}, ${participantIndex})">Eliminar</button>
                    </div>
                </article>
            `)
            .join("") || `<p class="small-text">Encara no hi ha respostes del formulari.</p>`;
    } catch (error) {
        console.error("Error en renderRespostesForm:", error);
    }
}

function renderPiro() {
    try {
        document.getElementById("stock-carretilles").innerText = state.piroStock.carretilles;
        document.getElementById("stock-infantils").innerText = state.piroStock.infantils;
        document.getElementById("stock-brolladors").innerText = state.piroStock.brolladors;
        document.getElementById("stock-efectes").innerText = state.piroStock.efectes;

        const select = document.getElementById("piro-sortida-select");
        if (select) {
            select.innerHTML = `<option value="">Selecciona sortida</option>${state.sortides
                .map((trip, index) => `<option value="${index}">${trip.nom} · ${formatDate(trip.data)}</option>`)
                .join("")}`;
        }

        const historialContainer = document.getElementById("historial-piro-complet");
        if (historialContainer) {
            const historialPiro = state.sortides
                .filter((trip) => Object.values(trip.piroUsada || {}).some((value) => Number(value) > 0))
                .sort((a, b) => new Date(b.data) - new Date(a.data))
                .map(
                    (trip) => `
                        <article class="board-card">
                            <h3>${trip.nom}</h3>
                            <div class="meta-line">${formatDate(trip.data)} · ${trip.lloc}</div>
                            <p>${formatPiroUsada(trip.piroUsada)}</p>
                        </article>
                    `
                )
                .join("");
            
            historialContainer.innerHTML = historialPiro || '<p class="small-text">No hi ha registres de piro utilitzada en cap sortida.</p>';
        }

        const piroSortides = state.sortides
            .filter((trip) => Object.values(trip.piroUsada || {}).some((value) => Number(value) > 0))
            .map(
                (trip) => `
                    <article class="board-card">
                        <h3>${trip.nom}</h3>
                        <div class="meta-line">${formatDate(trip.data)} · ${trip.lloc}</div>
                        <p>${formatPiroUsada(trip.piroUsada)}</p>
                    </article>
                `
            )
            .join("");

        const existing = document.getElementById("lista-reserves-piro");
        if (existing) existing.innerHTML = piroSortides || '<p class="small-text">No hi ha registres de piro utilitzada en sortides.</p>';
    } catch (error) {
        console.error("Error en renderPiro:", error);
    }
}

function renderVestuari() {
    document.getElementById("stock-dalt-grid").innerHTML = renderStockBloc("dalt", "Part de dalt");
    document.getElementById("stock-baix-grid").innerHTML = renderStockBloc("baix", "Pantalon");

    document.getElementById("lista-vestuari").innerHTML = state.vestuariAssignacions
        .map((item, index) => ({
            item,
            index,
            teRobaPersonal: item.daltEstat === "persona" || item.baixEstat === "persona"
        }))
        .sort((a, b) => b.teRobaPersonal - a.teRobaPersonal)
        .map(({ item, index, teRobaPersonal }) => {
            const indicator = teRobaPersonal ? '<span class="roba-persona-indicator"></span>' : '';

            return `
                <article class="board-card">
                    <div class="card-header">
                        <h3>${item.nom}</h3>
                        ${indicator}
                    </div>
                    <p><strong>Part de dalt:</strong> ${formatGarment(item.daltTalla, item.daltEstat)}</p>
                    <p><strong>Pantalon:</strong> ${formatGarment(item.baixTalla, item.baixEstat)}</p>
                    <div class="actions-row">
                        <button onclick="editarVestuari(${index})">Editar</button>
                        <button onclick="eliminarVestuari(${index})">Eliminar</button>
                    </div>
                </article>
            `;
        })
        .join("");
    
    // Renderizar selector de salidas para reservas
    const reservaSelect = document.getElementById("reserva-sortida-select");
    if (reservaSelect) {
        const currentValue = reservaSelect.value;
        reservaSelect.innerHTML = `<option value="">Selecciona una sortida</option>${state.sortides
            .map((trip, index) => `<option value="${index}">${trip.nom} · ${formatDate(trip.data)}</option>`)
            .join("")}`;
        if (currentValue && state.sortides[currentValue]) {
            reservaSelect.value = currentValue;
        }
    }
    
    renderReservesRoba();
}

function renderReservesRoba() {
    const sortidaIndex = document.getElementById("reserva-sortida-select")?.value;
    const infoContainer = document.getElementById("reserva-roba-info");
    const listContainer = document.getElementById("lista-reserves-roba");
    
    if (!sortidaIndex && sortidaIndex !== "0") {
        if (infoContainer) infoContainer.innerHTML = "";
        if (listContainer) listContainer.innerHTML = "";
        return;
    }
    
    const sortida = state.sortides[sortidaIndex];
    const reservesSortida = state.reservesRoba.filter(r => r.sortidaId === String(sortidaIndex));
    
    if (infoContainer) {
        infoContainer.innerHTML = `
            <p><strong>Sortida:</strong> ${sortida.nom}</p>
            <p><strong>Data:</strong> ${formatDate(sortida.data)}</p>
            <p><strong>Persones amb reserva:</strong> ${reservesSortida.length}</p>
            <button class="btn-primary full" onclick="openReservaRobaModal(${sortidaIndex})">Afegir reserva</button>
        `;
    }
    
    if (listContainer) {
        listContainer.innerHTML = reservesSortida.length > 0 
            ? reservesSortida.map((reserva, index) => {
                const globalIndex = state.reservesRoba.findIndex(r => r === reserva);
                return `
                <article class="board-card">
                    <div class="card-header">
                        <h3>${reserva.nom}</h3>
                    </div>
                    <p><strong>Part de dalt:</strong> ${formatGarment(reserva.daltTalla, reserva.daltEstat)}</p>
                    <p><strong>Pantalon:</strong> ${formatGarment(reserva.baixTalla, reserva.baixEstat)}</p>
                    <div class="actions-row">
                        <button onclick="editarReservaRoba(${globalIndex})">Editar</button>
                        <button onclick="eliminarReservaRoba(${globalIndex})">Eliminar</button>
                        <button onclick="convertirReservaEnAssignacio(${globalIndex})">Afegir a assignacions</button>
                    </div>
                </article>
            `}).join("")
            : '<p class="small-text">No hi ha reserves per aquesta sortida.</p>';
    }
}

function renderStockBloc(type, label) {
    return `
        <div class="grid-stock">
            ${Object.keys(state.vestuariStock[type])
                .map((size) => {
                    const summary = getVestuariSummary(type, size);
                    const totalClass = summary.persona > 0 ? 'stock-descuadre' : '';
                    return `
                        <div class="stock-card">
                            <small>${label} ${size}</small>
                            <strong>${summary.guardarropa}</strong>
                            <div class="meta-line ${totalClass}">Total peces: ${summary.total}</div>
                            <div class="meta-line">Amb persona: ${summary.persona}</div>
                            <div class="meta-line">Guardarropa: ${summary.guardarropa}</div>
                            <div class="controls">
                                <button onclick="updateVestuariStock('${type}', '${size}', -1)">-1</button>
                                <button onclick="updateVestuariStock('${type}', '${size}', 1)">+1</button>
                            </div>
                        </div>
                    `;
                })
                .join("")}
        </div>
    `;
}

function getVestuariSummary(type, size) {
    const guardarropa = state.vestuariStock[type][size] || 0;
    const personaField = type === "dalt" ? "daltEstat" : "baixEstat";
    const tallaField = type === "dalt" ? "daltTalla" : "baixTalla";
    const persona = state.vestuariAssignacions.filter(
        (item) => item[tallaField] === size && item[personaField] === "persona"
    ).length;
    const total = guardarropa + persona;
    return { total, persona, guardarropa };
}

function formatGarment(size, stateLabel) {
    if (!size) return "Sense assignar";
    return `Talla ${size} · ${stateLabel === "persona" ? "amb la persona" : "al guardarropa"}`;
}

function renderTabals() {
    const recuentContainer = document.getElementById("recuent-tabalers");
    const tabalersContainer = document.getElementById("lista-tabalers");
    
    if (!recuentContainer || !tabalersContainer) return;

    const aptesAdults = state.tabalers.filter((member) => member.tipus === "adult" && member.assajosMes >= 1).length;
    const aptesInfantils = state.tabalers.filter((member) => member.tipus === "infantil" && member.assajosMes >= 1).length;
    const totalAdults = state.tabalers.filter((member) => member.tipus === "adult").length;
    const totalInfantils = state.tabalers.filter((member) => member.tipus === "infantil").length;

    recuentContainer.innerHTML = `
        <div class="board-card">
            <div class="stats-grid">
                <div class="metric-card">
                    <span>Adults aptes</span>
                    <strong>${aptesAdults}/${totalAdults}</strong>
                </div>
                <div class="metric-card">
                    <span>Infantils aptes</span>
                    <strong>${aptesInfantils}/${totalInfantils}</strong>
                </div>
            </div>
            <p class="small-text">Els tabalers han d'assajar minim un cop al mes per estar en condicions de sortir.</p>
        </div>
    `;

    tabalersContainer.innerHTML = state.tabalers
        .map(
            (member, index) => `
                <article class="board-card">
                    <h3>${member.nom}</h3>
                    <div class="priority-bar">
                        <span class="badge ${esAptePerSortida(member) ? "baixa" : "alta"}">
                            ${esAptePerSortida(member) ? "apte" : "no apte"}
                        </span>
                        <span class="badge ${member.tipus === "infantil" ? "mitjana" : "oberta"}">${member.tipus}</span>
                    </div>
                    <p>${explicacioAptitud(member)}</p>
                    <div class="meta-line">Edat: ${member.edat || "-"} · Assajos aquest mes: ${member.assajosMes}</div>
                    <div class="actions-row">
                        <button onclick="editarTabaler(${index})">Editar</button>
                        <button onclick="sumarAssaig(${index})">+1 assaig</button>
                        <button onclick="eliminarTabaler(${index})">Eliminar</button>
                    </div>
                </article>
            `
        )
        .join("");
}

// Funciones deprecated - ya no se usan en la UI tras eliminar tabalers
function esAptePerSortida(member) {
    return true;
}

function explicacioAptitud(member) {
    return "";
}

// ===== TABALS SECTION - NEW DESIGN =====

let currentCalendarDate = new Date();
let currentAssaigIndex = null;
let currentUser = "Usuari"; // En producción, esto vendría de Firebase Auth
const TABALS_PASSWORD = 'tabals2026';
let capTabalAuthResolver = null;

function autoritzarCapTabal() {
    const modal = document.getElementById('modal-cap-tabal-auth');
    const form = document.getElementById('form-cap-tabal-auth');
    const passwordInput = document.getElementById('cap-tabal-password');
    const error = document.getElementById('cap-tabal-auth-error');
    if (!modal || !form || !passwordInput || !error) return Promise.resolve(false);

    passwordInput.value = '';
    error.textContent = '';
    modal.style.display = 'flex';
    window.setTimeout(() => passwordInput.focus(), 0);

    return new Promise(resolve => {
        capTabalAuthResolver = resolve;
    });
}

function submitCapTabalAuth(event) {
    event.preventDefault();
    const passwordInput = document.getElementById('cap-tabal-password');
    const error = document.getElementById('cap-tabal-auth-error');
    if (passwordInput.value !== TABALS_PASSWORD) {
        error.textContent = 'Contrasenya incorrecta. Torna-ho a provar.';
        passwordInput.value = '';
        passwordInput.focus();
        return false;
    }

    document.getElementById('modal-cap-tabal-auth').style.display = 'none';
    const resolve = capTabalAuthResolver;
    capTabalAuthResolver = null;
    resolve?.(true);
    return false;
}

function cancelCapTabalAuth() {
    document.getElementById('modal-cap-tabal-auth').style.display = 'none';
    const resolve = capTabalAuthResolver;
    capTabalAuthResolver = null;
    resolve?.(false);
}

function escapeTabalsText(value) {
    return String(value || '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

// Navegación de sub-tabs de Tabals
function showTabalsSubTab(tabId) {
    document.querySelectorAll('.tabals-subcontent').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.tabals-subnav-item').forEach(el => el.classList.remove('active'));

    document.getElementById(tabId).classList.add('active');
    document.getElementById('btn-' + tabId).classList.add('active');

    if (tabId === 'tabals-calendari') {
        renderCalendar();
        renderAssajosList();
    } else if (tabId === 'tabals-ritmos') {
        renderRitmos();
    } else if (tabId === 'tabals-estat') {
        renderEstatTabals();
    }
}

function renderEstatTabals() {
    const container = document.getElementById('lista-estat-tabals');
    if (!container) return;

    if (!state.estatTabals.length) {
        container.innerHTML = '<p class="small-text">Encara no hi ha instruments afegits.</p>';
        return;
    }

    container.innerHTML = state.estatTabals.map((item, index) => {
        const correcte = item.estat === 'correcte';
        return `
            <article class="estat-tabal-card ${correcte ? 'is-correcte' : 'needs-review'}">
                <span class="estat-tabal-indicator" aria-hidden="true"></span>
                <div class="estat-tabal-info">
                    <strong>Tabal ${item.numero}</strong>
                    <span>${correcte ? 'Correcte' : 'Cal revisar'}</span>
                </div>
                <button type="button" class="estat-tabal-toggle" onclick="toggleEstatTabal(${index})" aria-label="${correcte ? 'Marcar per revisar' : 'Marcar com a correcte'}">
                    ${correcte ? 'Marcar per revisar' : 'Marcar correcte'}
                </button>
                <button type="button" class="estat-tabal-delete" onclick="eliminarEstatTabal(${index})" aria-label="Eliminar tabal ${item.numero}">×</button>
            </article>
        `;
    }).join('');
}

function toggleEstatTabal(index) {
    const item = state.estatTabals[index];
    if (!item) return;
    item.estat = item.estat === 'correcte' ? 'revisar' : 'correcte';
    renderEstatTabals();
    saveState();
}

async function eliminarEstatTabal(index) {
    if (!state.estatTabals[index] || !(await autoritzarCapTabal())) return;
    const numero = state.estatTabals[index].numero;
    state.estatTabals.splice(index, 1);
    renderEstatTabals();
    saveState();
    showToast(`Tabal ${numero} eliminat`, 'success');
}

async function afegirEstatTabal(event) {
    event.preventDefault();
    const input = document.getElementById('estat-tabal-numero');
    const numero = Number(input.value);
    if (!Number.isInteger(numero) || numero < 1) return;
    const duplicate = state.estatTabals.some(item => item.numero === numero);
    if (duplicate) {
        showToast(`El tabal ${numero} ja està afegit`, 'error');
        return;
    }

    if (!(await autoritzarCapTabal())) return;
    state.estatTabals.push({ numero, estat: 'revisar' });
    state.estatTabals.sort((a, b) => a.numero - b.numero);
    document.getElementById('form-estat-tabal').reset();
    renderEstatTabals();
    saveState();
    showToast(`Tabal ${numero} afegit`, 'success');
}

// Calendario
function renderCalendar() {
    syncReminderToggleUI();
    const year = currentCalendarDate.getFullYear();
    const month = currentCalendarDate.getMonth();

    const monthNames = ['Gener', 'Febrer', 'Març', 'Abril', 'Maig', 'Juny',
                       'Juliol', 'Agost', 'Setembre', 'Octubre', 'Novembre', 'Desembre'];

    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);
    // getDay() devuelve 0 para domingo, 1 para lunes, etc.
    // Queremos que lunes sea 0, así que ajustamos: (day + 6) % 7
    const startingDay = (firstDay.getDay() + 6) % 7;
    const totalDays = lastDay.getDate();

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let calendarHTML = `
        <div class="calendar-container">
            <div class="calendar-header">
                <button type="button" onclick="changeMonth(-1)" class="btn-nav"><i class="fas fa-chevron-left"></i></button>
                <h3>${monthNames[month]} ${year}</h3>
                <button type="button" onclick="changeMonth(1)" class="btn-nav"><i class="fas fa-chevron-right"></i></button>
            </div>
            <div class="calendar-grid">
                <div class="calendar-day-header">L</div>
                <div class="calendar-day-header">M</div>
                <div class="calendar-day-header">X</div>
                <div class="calendar-day-header">J</div>
                <div class="calendar-day-header">V</div>
                <div class="calendar-day-header">S</div>
                <div class="calendar-day-header">D</div>
            </div>
            <div class="calendar-days">
    `;

    // Días vacíos antes del primer día del mes
    for (let i = 0; i < startingDay; i++) {
        calendarHTML += '<div class="calendar-day empty"></div>';
    }

    // Días del mes
    for (let day = 1; day <= totalDays; day++) {
        const date = new Date(year, month, day);
        const dayOfWeek = date.getDay();
        const isFriday = dayOfWeek === 5;
        const isToday = date.getTime() === today.getTime();

        // Buscar si hay ensayo este día - usar formato local
        const dateString = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const assaigDelDia = state.assajos.find(a => a.data === dateString);

        let classes = 'calendar-day';
        if (isFriday) classes += ' viernes';
        if (assaigDelDia?.tipus && assaigDelDia.tipus !== 'assaig') classes += ' dia-especial';
        if (isToday) classes += ' today';

        let content = `<span class="day-number">${day}</span>`;
        if (assaigDelDia?.titol) content += `<span class="assaig-count">${escapeTabalsText(assaigDelDia.titol)}</span>`;
        if (assaigDelDia && assaigDelDia.assistencia) {
            const confirmats = Object.keys(assaigDelDia.assistencia).length;
            if (confirmats > 0) {
                content += `<span class="assaig-count attendance-count" aria-label="${confirmats} ${confirmats === 1 ? 'persona' : 'persones'}" title="${confirmats} ${confirmats === 1 ? 'persona' : 'persones'}">${confirmats}</span>`;
            }
        }

        calendarHTML += `<div class="${classes}" onclick="handleCalendarClick(${year}, ${month}, ${day})">${content}</div>`;
    }

    calendarHTML += `
            </div>
        </div>
    `;

    const container = document.getElementById('calendar-tabals-container');
    if (container) {
        container.innerHTML = calendarHTML;
    }
}

function changeMonth(delta) {
    currentCalendarDate.setMonth(currentCalendarDate.getMonth() + delta);
    renderCalendar();
    renderAssajosList();
}

let pendingExtraAssaigDate = null;

async function handleCalendarClick(year, month, day) {
    const date = new Date(year, month, day);
    // Formatear fecha localmente para evitar problemas de zona horaria
    const dateString = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    // Els divendres continuen oberts per confirmar assistència. Per afegir un altre dia/tema cal la clau del cap de tabal.
    let assaigDelDia = state.assajos.find(a => a.data === dateString);

    if (!assaigDelDia) {
        const isFriday = date.getDay() === 5;
        let title = 'Assaig';
        let tipus = 'assaig';
        if (!isFriday) {
            if (!(await autoritzarCapTabal())) return;
            pendingExtraAssaigDate = dateString;
            document.getElementById('extra-assaig-data').textContent = date.toLocaleDateString('ca-ES', {
                weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
            });
            document.getElementById('form-extra-assaig').reset();
            document.getElementById('modal-extra-assaig').style.display = 'flex';
            document.getElementById('extra-assaig-titol').focus();
            return;
        }
        assaigDelDia = crearAssaigPerData(dateString, title, tipus);
    }

    openSimpleRSVPModal(state.assajos.indexOf(assaigDelDia));
}

function crearAssaigPerData(dateString, title, tipus) {
    const assaig = {
        data: dateString,
        tipus,
        titol: title,
        hora: '18:00',
        lloc: 'Lloc habitual',
        notes: '',
        assistencia: {},
        xat: [],
        recordatorisActivats: true,
        canvis: {}
    };
    state.assajos.push(assaig);
    renderCalendar();
    renderAssajosList();
    saveState();
    return assaig;
}

function cancelarExtraAssaig() {
    document.getElementById('modal-extra-assaig').style.display = 'none';
    pendingExtraAssaigDate = null;
}

function guardarExtraAssaig(event) {
    event.preventDefault();
    const title = document.getElementById('extra-assaig-titol').value.trim();
    if (!pendingExtraAssaigDate || !title) return;
    const assaig = crearAssaigPerData(pendingExtraAssaigDate, title, 'especial');
    cancelarExtraAssaig();
    openSimpleRSVPModal(state.assajos.indexOf(assaig));
}

// Lista de ensayos
function renderAssajosList() {
    const container = document.getElementById('lista-assajos');
    if (!container) return;

    const year = currentCalendarDate.getFullYear();
    const month = currentCalendarDate.getMonth();

    const assajosDelMes = state.assajos.filter(a => {
        const assaigDate = new Date(a.data);
        return assaigDate.getFullYear() === year && assaigDate.getMonth() === month;
    }).sort((a, b) => new Date(a.data) - new Date(b.data));

    if (assajosDelMes.length === 0) {
        container.innerHTML = '<p class="small-text">Clica en els divendres del calendari per afegir la teva assistència.</p>';
        return;
    }

    container.innerHTML = assajosDelMes.map((assaig, index) => {
        const realIndex = state.assajos.indexOf(assaig);
        const date = new Date(assaig.data);
        const formattedDate = date.toLocaleDateString('ca-ES', { weekday: 'long', day: 'numeric', month: 'long' });

        const assistents = Object.keys(assaig.assistencia || {});
        const tieneCambio = assaig.canvis && (assaig.canvis.hora || assaig.canvis.lloc || assaig.canvis.cancelat);

        const assistentsList = assistents.length > 0
            ? assistents.map(nom => `<span class="badge baixa">${nom}</span>`).join(' ')
            : '<span class="small-text">Encara no hi ha ningú confirmat</span>';

        return `
            <article class="assaig-card ${tieneCambio ? 'tiene-cambio' : ''}">
                <div class="assaig-card-header">
                    <div onclick="openSimpleRSVPModal(${realIndex})" style="cursor: pointer; flex: 1;">
                        <div class="assaig-card-date">${assaig.titol ? `${escapeTabalsText(assaig.titol)} · ` : ''}${formattedDate}</div>
                        <div class="assaig-card-time">${assaig.hora || '18:00'}</div>
                    </div>
                    <button type="button" onclick="openDeleteAssaigModal(${realIndex})" class="btn-delete-assaig" title="Eliminar assaig">
                        <i class="fas fa-trash"></i>
                    </button>
                </div>
                <div class="assaig-card-location" onclick="openSimpleRSVPModal(${realIndex})" style="cursor: pointer;">
                    <i class="fas fa-map-marker-alt"></i>
                    <span>${assaig.lloc}</span>
                </div>
                <div class="assaig-assistents" onclick="openSimpleRSVPModal(${realIndex})" style="cursor: pointer;">
                    <strong>Qui vindrà:</strong>
                    <div class="assistents-badges">${assistentsList}</div>
                </div>
            </article>
        `;
    }).join('');

    // Mostrar banner si hay cambios
    const algunCambio = assajosDelMes.some(a => a.canvis && (a.canvis.hora || a.canvis.lloc || a.canvis.cancelat));
    const banner = document.getElementById('assaig-cambio-banner');
    if (banner) {
        if (algunCambio) {
            banner.classList.remove('hidden');
        } else {
            banner.classList.add('hidden');
        }
    }
}

// Modal RSVP simple
function openSimpleRSVPModal(index) {
    currentAssaigIndex = index;
    const assaig = state.assajos[index];

    const date = new Date(assaig.data);
    const formattedDate = date.toLocaleDateString('ca-ES', { weekday: 'long', day: 'numeric', month: 'long' });

    document.getElementById('rassaig-info').innerHTML = `
        <strong>${assaig.titol ? `${escapeTabalsText(assaig.titol)} · ` : ''}${formattedDate}</strong>
        <span>${assaig.hora || '18:00'} · ${assaig.lloc}</span>
    `;

    document.getElementById('rsvp-hora').value = assaig.hora || '18:00';
    document.getElementById('form-simple-rsvp').reset();
    renderAssistentsList();
    toggleModal('modal-rsvp');
}

function renderAssistentsList() {
    const container = document.getElementById('rsvp-assistents-list');
    const assaig = state.assajos[currentAssaigIndex];

    if (!assaig.assistencia || Object.keys(assaig.assistencia).length === 0) {
        container.innerHTML = '<p class="small-text">Encara no hi ha ningú confirmat.</p>';
        return;
    }

    container.innerHTML = Object.entries(assaig.assistencia).map(([nom, data]) => {
        const time = new Date(data.timestamp).toLocaleTimeString('ca-ES', { hour: '2-digit', minute: '2-digit' });
        return `
            <div class="assistent-item">
                <span class="assistent-name">${nom}</span>
                <div style="display: flex; align-items: center; gap: 8px;">
                    <span class="assistent-time">${time}</span>
                    <button type="button" onclick="removeAssistent('${nom}')" class="assistent-remove">
                        <i class="fas fa-times"></i>
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

function removeAssistent(nom) {
    if (currentAssaigIndex === null) return;
    if (!confirm(`Segur que vols eliminar a ${nom} de la llista?`)) return;
    delete state.assajos[currentAssaigIndex].assistencia[nom];
    renderAssistentsList();
    renderCalendar();
    renderAssajosList();
    queueRemoteSave();
    showToast(`${nom} eliminat de la llista`, "success");
}

// Modal de eliminación de ensayo con contraseña
function openDeleteAssaigModal(index) {
    currentAssaigIndex = index;
    document.getElementById('form-delete-assaig').reset();
    toggleModal('modal-delete-assaig');
}

function confirmDeleteAssaig(password) {
    // Contraseña por defecto (en producción debería estar en configuración)
    const CORRECT_PASSWORD = 'tabals2026';

    if (password !== CORRECT_PASSWORD) {
        showToast('Contrasenya incorrecta', 'error');
        return false;
    }

    if (currentAssaigIndex === null) return false;

    state.assajos.splice(currentAssaigIndex, 1);
    toggleModal('modal-delete-assaig');
    renderCalendar();
    renderAssajosList();
    queueRemoteSave();
    showToast('Assaig eliminat correctament', 'success');
    return true;
}

// Chat/Notas del ensayo
function openXatAssaig(index) {
    currentAssaigIndex = index;
    const assaig = state.assajos[index];
    
    const date = new Date(assaig.data);
    const formattedDate = date.toLocaleDateString('ca-ES', { weekday: 'long', day: 'numeric', month: 'long' });
    
    document.getElementById('xat-assaig-info').innerHTML = `
        <strong>${formattedDate}</strong>
        <span>${assaig.hora || '20:00'} · ${assaig.lloc}</span>
    `;
    
    renderXatMessages();
    toggleModal('modal-xat-assaig');
}

function renderXatMessages() {
    const container = document.getElementById('xat-assaig-messages');
    const assaig = state.assajos[currentAssaigIndex];
    
    if (!assaig.xat || assaig.xat.length === 0) {
        container.innerHTML = '<p class="small-text">No hi ha notes per aquest assaig.</p>';
        return;
    }
    
    container.innerHTML = assaig.xat.map(msg => {
        const time = new Date(msg.timestamp).toLocaleTimeString('ca-ES', { hour: '2-digit', minute: '2-digit' });
        return `
            <div class="xat-message">
                <div class="xat-message-header">
                    <span class="xat-message-author">${msg.autor}</span>
                    <span class="xat-message-time">${time}</span>
                </div>
                <div class="xat-message-text">${msg.text}</div>
            </div>
        `;
    }).join('');
}

// Ritmos
function renderRitmos() {
    const container = document.getElementById('lista-ritmos');
    if (!container) return;

    if (state.ritmos.length === 0) {
        container.innerHTML = '<p class="small-text">No hi ha ritmes carregats.</p>';
        return;
    }

    container.innerHTML = state.ritmos.map((ritmo, index) => `
        <article class="ritmo-card">
            <div class="ritmo-card-header">
                <h3>${ritmo.nom}</h3>
                <span class="ritmo-badge">${ritmo.tipus}</span>
            </div>
            <p>${ritmo.descripcio || ''}</p>
            ${ritmo.fitxerAudio ? `
                <div class="ritmo-audio-player">
                    <audio controls>
                        <source src="${ritmo.fitxerAudio}" type="${ritmo.fitxerAudio.match(/^data:([^;,]+)/)?.[1] || 'audio/mpeg'}">
                        El teu navegador no suporta àudio.
                    </audio>
                </div>
            ` : ''}
            <div class="ritmo-actions">
                <button onclick="editarRitmo(${index})">Editar</button>
                <button onclick="eliminarRitmo(${index})">Eliminar</button>
            </div>
        </article>
    `).join('');
}

async function compressRitmoAudio(file, onProgress = () => {}) {
    const maxBytes = 4 * 1024 * 1024;
    if (!file.type.startsWith('audio/')) throw new Error('Selecciona un fitxer d’àudio');
    if (!window.AudioContext && !window.webkitAudioContext) throw new Error('Aquest navegador no permet convertir àudio');
    if (!window.MediaRecorder) throw new Error('Aquest navegador no permet comprimir àudio');

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    const audioContext = new AudioContextClass();
    let source;
    let recorder;
    let progressTimer;
    try {
        onProgress(null, 'Preparant l’àudio…');
        const audioBuffer = await audioContext.decodeAudioData(await file.arrayBuffer());
        const destination = audioContext.createMediaStreamDestination();
        source = audioContext.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(destination);

        const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) throw new Error('El navegador no admite un formato de compresión compatible');

        const chunks = [];
        recorder = new MediaRecorder(destination.stream, { mimeType, audioBitsPerSecond: 96000 });
        const recording = new Promise((resolve, reject) => {
            recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
            recorder.onerror = () => reject(new Error('No se ha podido comprimir el audio'));
            recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
        });
        source.onended = () => { if (recorder.state !== 'inactive') recorder.stop(); };
        recorder.start();
        const startedAt = audioContext.currentTime;
        progressTimer = window.setInterval(() => {
            const percent = Math.min(99, Math.round(((audioContext.currentTime - startedAt) / audioBuffer.duration) * 100));
            onProgress(percent, `Comprimint l’àudio… ${percent}%`);
        }, 150);
        source.start();
        const compressed = await recording;
        window.clearInterval(progressTimer);
        onProgress(99, 'Preparant el fitxer comprimit…');
        if (compressed.size > maxBytes) throw new Error('El audio comprimido supera los 4 MB; prueba con un audio más corto');
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('No se ha podido leer el audio comprimido'));
            reader.onprogress = event => {
                if (event.lengthComputable) {
                    const percent = Math.min(99, 99 + Math.floor((event.loaded / event.total) * 1));
                    onProgress(percent, `Preparant el fitxer comprimit… ${percent}%`);
                }
            };
            reader.readAsDataURL(compressed);
        });
    } finally {
        window.clearInterval(progressTimer);
        source?.disconnect();
        recorder?.stream.getTracks().forEach(track => track.stop());
        await audioContext.close();
    }
}

async function openRitmoModal() {
    if (!(await autoritzarCapTabal())) return;
    document.getElementById('modal-ritmo-title').textContent = 'Nou ritme';
    document.getElementById('form-ritmo').reset();
    document.getElementById('ritmo-index').value = '';
    document.getElementById('ritmo-audio-status').textContent = '';
    document.getElementById('ritmo-audio-progress-wrap').hidden = true;
    toggleModal('modal-ritmo');
}

async function editarRitmo(index) {
    if (!(await autoritzarCapTabal())) return;
    const ritmo = state.ritmos[index];
    document.getElementById('modal-ritmo-title').textContent = 'Editar ritme';
    document.getElementById('ritmo-index').value = index;
    document.getElementById('ritmo-nom').value = ritmo.nom;
    document.getElementById('ritmo-tipus').value = ritmo.tipus;
    document.getElementById('ritmo-audio').value = ritmo.fitxerAudio?.startsWith('data:audio/') ? '' : (ritmo.fitxerAudio || '');
    document.getElementById('ritmo-audio-file').value = '';
    document.getElementById('ritmo-audio-status').textContent = ritmo.fitxerAudio?.startsWith('data:audio/') ? 'Hi ha una gravació d’àudio desada.' : '';
    document.getElementById('ritmo-audio-progress-wrap').hidden = true;
    document.getElementById('ritmo-descripcio').value = ritmo.descripcio || '';
    toggleModal('modal-ritmo');
}

async function eliminarRitmo(index) {
    if (!(await autoritzarCapTabal())) return;
    const ritmo = state.ritmos[index];
    if (!ritmo || !confirmDelete(ritmo.nom)) return;
    state.ritmos.splice(index, 1);
    renderRitmos();
    saveState();
}

// Banner de cambios
function hideCambioBanner() {
    document.getElementById('assaig-cambio-banner').classList.add('hidden');
}

const REMINDERS_ENABLED_KEY = "lapigota_reminders_enabled";
const NOTIFIED_ASSAJOS_KEY = "lapigota_notified_assajos";

function syncReminderToggleUI() {
    const toggle = document.getElementById("reminder-toggle");
    if (!toggle) return;
    const isEnabled = localStorage.getItem(REMINDERS_ENABLED_KEY) === "true";
    if ("Notification" in window && Notification.permission === "granted" && isEnabled) {
        toggle.checked = true;
    } else if ("Notification" in window && Notification.permission === "denied") {
        toggle.checked = false;
        localStorage.setItem(REMINDERS_ENABLED_KEY, "false");
    } else {
        toggle.checked = isEnabled;
    }
}

async function toggleReminderSettings() {
    const toggle = document.getElementById("reminder-toggle");
    if (!toggle) return;
    const enabled = toggle.checked;

    if (enabled) {
        const hasPermission = await requestNotificationPermission();
        if (!hasPermission) {
            toggle.checked = false;
            localStorage.setItem(REMINDERS_ENABLED_KEY, "false");
            showToast("Permís de notificacions no concedit.", "warning");
            return;
        }
        localStorage.setItem(REMINDERS_ENABLED_KEY, "true");
        showToast("Recordatoris d'assajos activats 🥁", "success");
        checkAssaigReminders();
    } else {
        localStorage.setItem(REMINDERS_ENABLED_KEY, "false");
        showToast("Recordatoris d'assajos desactivats", "info");
    }
}

function getNotifiedAssajos() {
    try {
        return JSON.parse(localStorage.getItem(NOTIFIED_ASSAJOS_KEY) || "[]");
    } catch {
        return [];
    }
}

function addNotifiedAssaig(id) {
    const list = getNotifiedAssajos();
    if (!list.includes(id)) {
        list.push(id);
        localStorage.setItem(NOTIFIED_ASSAJOS_KEY, JSON.stringify(list));
    }
}

function checkAssaigReminders() {
    const isEnabled = localStorage.getItem(REMINDERS_ENABLED_KEY) === "true";
    if (!isEnabled || !("Notification" in window) || Notification.permission !== "granted") return;
    if (!state.assajos || !Array.isArray(state.assajos)) return;

    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowStr = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;

    const notifiedList = getNotifiedAssajos();

    state.assajos.forEach((assaig) => {
        if (!assaig || !assaig.data || assaig.canvis?.cancelat) return;
        const assaigId = `${assaig.data}_${assaig.hora || "20:00"}_${assaig.lloc || "local"}`;

        if (notifiedList.includes(assaigId)) return;

        if (assaig.data === todayStr) {
            const bodyText = `Avui hi ha assaig a les ${assaig.hora || "20:00"}${assaig.lloc ? " a " + assaig.lloc : ""}.`;
            sendLocalNotification("Recordatori d'assaig! 🥁", bodyText, { tag: `assaig-${assaigId}` });
            addNotifiedAssaig(assaigId);
        } else if (assaig.data === tomorrowStr) {
            const bodyText = `Demà hi ha assaig a les ${assaig.hora || "20:00"}${assaig.lloc ? " a " + assaig.lloc : ""}.`;
            sendLocalNotification("Recordatori d'assaig! 🥁", bodyText, { tag: `assaig-${assaigId}` });
            addNotifiedAssaig(assaigId);
        }
    });
}

// RenderTabals simplificado (se mantiene para compatibilidad pero no se usa en la UI)
renderTabals = function() {
    // Ya no se muestra en la UI, pero se mantiene la función por compatibilidad
    const recuentContainer = document.getElementById("recuent-tabalers");
    const tabalersContainer = document.getElementById("lista-tabalers");

    if (!recuentContainer || !tabalersContainer) return;

    const aptesAdults = state.tabalers.filter((member) => member.tipus === "adult" && member.assajosMes >= 1).length;
    const aptesInfantils = state.tabalers.filter((member) => member.tipus === "infantil" && member.assajosMes >= 1).length;
    const totalAdults = state.tabalers.filter((member) => member.tipus === "adult").length;
    const totalInfantils = state.tabalers.filter((member) => member.tipus === "infantil").length;

    recuentContainer.innerHTML = `
        <div class="board-card">
            <div class="stats-grid">
                <div class="metric-card">
                    <span>Adults aptes</span>
                    <strong>${aptesAdults}/${totalAdults}</strong>
                </div>
                <div class="metric-card">
                    <span>Infantils aptes</span>
                    <strong>${aptesInfantils}/${totalInfantils}</strong>
                </div>
            </div>
            <p class="small-text">Els tabalers han d'assajar minim un cop al mes per estar en condicions de sortir.</p>
        </div>
    `;

    tabalersContainer.innerHTML = state.tabalers
        .map(
            (member, index) => `
                <article class="board-card">
                    <h3>${member.nom}</h3>
                    <div class="priority-bar">
                        <span class="badge ${esAptePerSortida(member) ? "baixa" : "alta"}">
                            ${esAptePerSortida(member) ? "apte" : "no apte"}
                        </span>
                        <span class="badge ${member.tipus === "infantil" ? "mitjana" : "oberta"}">${member.tipus}</span>
                        <span class="badge">${member.instrument || 'tabal'}</span>
                    </div>
                    <p>${explicacioAptitud(member)}</p>
                    <div class="meta-line">Edat: ${member.edat || "-"} · Assajos aquest mes: ${member.assajosMes}</div>
                    <div class="actions-row">
                        <button onclick="editarTabaler(${index})">Editar</button>
                        <button onclick="sumarAssaig(${index})">+1 assaig</button>
                        <button onclick="eliminarTabaler(${index})">Eliminar</button>
                    </div>
                </article>
            `
        )
        .join("");
};

// Event listeners para nuevos formularios
document.addEventListener('DOMContentLoaded', function() {
    // Formulario simple RSVP
    const formSimpleRSVP = document.getElementById("form-simple-rsvp");
    if (formSimpleRSVP) {
        formSimpleRSVP.onsubmit = function(event) {
            event.preventDefault();
            const nom = document.getElementById("rsvp-nom").value.trim();

            if (!nom || currentAssaigIndex === null) return;

            if (!state.assajos[currentAssaigIndex].assistencia) {
                state.assajos[currentAssaigIndex].assistencia = {};
            }

            state.assajos[currentAssaigIndex].assistencia[nom] = {
                estat: 'confirmat',
                timestamp: new Date().toISOString()
            };

            document.getElementById("rsvp-nom").value = "";
            renderAssistentsList();
            renderCalendar();
            renderAssajosList();
            queueRemoteSave();
            showToast(`${nom} afegit a la llista`, "success");
        };
    }

    // Formulario de edición de hora
    const formEditHora = document.getElementById("form-edit-hora");
    if (formEditHora) {
        formEditHora.onsubmit = function(event) {
            event.preventDefault();
            const hora = document.getElementById("rsvp-hora").value;

            if (!hora || currentAssaigIndex === null) return;

            state.assajos[currentAssaigIndex].hora = hora;
            document.getElementById('rassaig-info').innerHTML = `
                <strong>${new Date(state.assajos[currentAssaigIndex].data).toLocaleDateString('ca-ES', { weekday: 'long', day: 'numeric', month: 'long' })}</strong>
                <span>${hora} · ${state.assajos[currentAssaigIndex].lloc}</span>
            `;
            renderCalendar();
            renderAssajosList();
            queueRemoteSave();
            showToast("Hora actualitzada", "success");
        };
    }

    // Formulario de eliminación de ensayo
    const formExtraAssaig = document.getElementById('form-extra-assaig');
    if (formExtraAssaig) formExtraAssaig.onsubmit = guardarExtraAssaig;

    const formDeleteAssaig = document.getElementById("form-delete-assaig");
    if (formDeleteAssaig) {
        formDeleteAssaig.onsubmit = function(event) {
            event.preventDefault();
            const password = document.getElementById("delete-assaig-password").value;
            confirmDeleteAssaig(password);
        };
    }

    // Formulario de ritmo
    const formEstatTabal = document.getElementById('form-estat-tabal');
    if (formEstatTabal) formEstatTabal.onsubmit = afegirEstatTabal;

    const formRitmo = document.getElementById("form-ritmo");
    if (formRitmo) {
        formRitmo.onsubmit = async function(event) {
            event.preventDefault();
            const index = document.getElementById("ritmo-index").value;
            const audioFile = document.getElementById('ritmo-audio-file').files[0];
            let fitxerAudio = document.getElementById("ritmo-audio").value.trim();
            if (!fitxerAudio && index !== "") fitxerAudio = state.ritmos[Number(index)]?.fitxerAudio || '';
            if (audioFile) {
                if (!audioFile.type.startsWith('audio/')) {
                    showToast('Selecciona un fitxer d’àudio', 'error');
                    return;
                }
                try {
                    const progressWrap = document.getElementById('ritmo-audio-progress-wrap');
                    const progressBar = document.getElementById('ritmo-audio-progress');
                    const progressLabel = document.getElementById('ritmo-audio-progress-label');
                    const submitButton = event.target.querySelector('button[type="submit"]');
                    progressWrap.hidden = false;
                    progressBar.removeAttribute('value');
                    progressLabel.textContent = 'Preparant l’àudio…';
                    submitButton.disabled = true;
                    fitxerAudio = await compressRitmoAudio(audioFile, (percent, label) => {
                        progressLabel.textContent = label;
                        if (percent === null) progressBar.removeAttribute('value');
                        else progressBar.value = percent;
                    });
                    progressBar.value = 100;
                    progressLabel.textContent = 'Àudio preparat · 100%';
                } catch (error) {
                    showToast(error.message || 'No s’ha pogut comprimir el fitxer d’àudio', 'error');
                    return;
                } finally {
                    const submitButton = event.target.querySelector('button[type="submit"]');
                    if (submitButton) submitButton.disabled = false;
                }
            }
            const ritmoData = {
                nom: document.getElementById("ritmo-nom").value,
                tipus: document.getElementById("ritmo-tipus").value,
                fitxerAudio,
                descripcio: document.getElementById("ritmo-descripcio").value
            };

            if (index === "") {
                state.ritmos.push(ritmoData);
            } else {
                state.ritmos[index] = ritmoData;
            }

            event.target.reset();
            document.getElementById("ritmo-index").value = "";
            toggleModal("modal-ritmo");
            renderRitmos();
            saveState();
            showToast("Ritme desat correctament", "success");
        };
    }
    
    // Formulario de chat del ensayo
    const formXatAssaig = document.getElementById("form-xat-assaig");
    if (formXatAssaig) {
        formXatAssaig.onsubmit = function(event) {
            event.preventDefault();
            const input = document.getElementById("xat-assaig-input");
            const text = input.value.trim();
            
            if (!text || currentAssaigIndex === null) return;
            
            if (!state.assajos[currentAssaigIndex].xat) {
                state.assajos[currentAssaigIndex].xat = [];
            }
            
            state.assajos[currentAssaigIndex].xat.push({
                autor: currentUser,
                text: text,
                timestamp: new Date().toISOString()
            });
            
            input.value = "";
            renderXatMessages();
            renderAssajosList();
        };
    }
});

function openBestiaModal() {
    document.getElementById("modal-bestia-title").innerText = "Nou contacte bestiari";
    document.getElementById("form-bestia").reset();
    document.getElementById("b-index").value = "";
    toggleModal("modal-bestia");
}

function editarBestia(index) {
    const bestia = state.bestiari[index];
    document.getElementById("modal-bestia-title").innerText = "Editar contacte bestiari";
    document.getElementById("b-index").value = index;
    document.getElementById("b-nom").value = bestia.nom;
    document.getElementById("b-poblacio").value = bestia.poblacio || "";
    document.getElementById("b-feina").value = bestia.feina || "";
    document.getElementById("b-contacte-nom").value = bestia.contacteNom || "";
    document.getElementById("b-contacte-telefon").value = bestia.contacteTelefon || "";
    toggleModal("modal-bestia");
}

function eliminarBestia(index) {
    const bestia = state.bestiari[index];
    if (!bestia || !confirmDelete(bestia.nom)) return;
    state.bestiari.splice(index, 1);
    renderAll();
}

function renderBestiari() {
    const container = document.getElementById("lista-bestiari");
    if (!container) return;

    if (!state.bestiari || state.bestiari.length === 0) {
        container.innerHTML = '<p class="small-text">No hi ha bèsties registrades. Afegeix-ne una prement el botó "+".</p>';
    } else {
        container.innerHTML = state.bestiari
            .map((bestia, index) => {
                const cleanPhone = (bestia.contacteTelefon || "").replace(/\D/g, "");
                const waPhone = cleanPhone.length === 9 ? "34" + cleanPhone : cleanPhone;
                const hasContact = bestia.contacteNom || bestia.contacteTelefon;

                return `
                    <article class="board-card person-card">
                        <h3>${escapeHtml(bestia.nom)}</h3>
                        <div class="priority-bar">
                            <span class="badge oberta">${escapeHtml(bestia.poblacio)}</span>
                        </div>
                        ${bestia.feina ? `<p><strong>Feina:</strong> ${escapeHtml(bestia.feina)}</p>` : ""}
                        
                        ${hasContact ? `
                            <div class="contact-box">
                                <div class="contact-icon-wrapper">
                                    <i class="fas fa-user-shield"></i>
                                </div>
                                <div class="contact-details">
                                    <small>Persona de contacte</small>
                                    <strong>${escapeHtml(bestia.contacteNom || "Sense nom")}</strong>
                                    ${bestia.contacteTelefon ? `<span>${escapeHtml(bestia.contacteTelefon)}</span>` : ""}
                                </div>
                                ${bestia.contacteTelefon ? `
                                    <div class="contact-quick-actions">
                                        <a href="tel:${cleanPhone}" class="btn-quick-call" title="Trucar">
                                            <i class="fas fa-phone"></i>
                                        </a>
                                        <a href="https://wa.me/${waPhone}" target="_blank" class="btn-quick-wa" title="WhatsApp">
                                            <i class="fab fa-whatsapp"></i>
                                        </a>
                                    </div>
                                ` : ""}
                            </div>
                        ` : ""}
                        
                        <div class="actions-row">
                            <button onclick="editarBestia(${index})">Editar</button>
                            <button onclick="eliminarBestia(${index})">Eliminar</button>
                        </div>
                    </article>
                `;
            })
            .join("");
    }

    // Inicializar mapa y selector de salidas
    const mapaContainer = document.getElementById("mapa-bestiari");
    if (mapaContainer && !mapa) {
        inicialitzarMapa();
    }

    const sortidaSelect = document.getElementById("sortida-mapa-select");
    if (sortidaSelect) {
        const currentValue = sortidaSelect.value;
        sortidaSelect.innerHTML = `<option value="">Selecciona sortida</option>${state.sortides
            .map((trip, index) => `<option value="${index}">${trip.nom} · ${formatDate(trip.data)}</option>`)
            .join("")}`;
        if (currentValue !== "" && state.sortides[currentValue]) {
            sortidaSelect.value = currentValue;
        }
    }
}

function updateStock(type, amount) {
    state.piroStock[type] = Math.max(0, (state.piroStock[type] || 0) + amount);
    renderAll();
}

function adjustStockFromSortida(sortida, direction) {
    if (!sortida?.piroUsada) return;
    Object.entries(sortida.piroUsada).forEach(([key, value]) => {
        const current = state.piroStock[key] || 0;
        state.piroStock[key] = Math.max(0, current + Number(value || 0) * direction);
    });
}

function getAvailablePiroForEdit(index = "") {
    const available = { ...state.piroStock };
    if (index !== "") {
        const previous = state.sortides[index]?.piroUsada || {};
        Object.keys(available).forEach((key) => {
            available[key] += Number(previous[key] || 0);
        });
    }
    return available;
}

function readSortidaPiroReserva() {
    return {
        carretilles: Number(document.getElementById("s-piro-carretilles").value || 0),
        infantils: Number(document.getElementById("s-piro-infantils").value || 0),
        brolladors: Number(document.getElementById("s-piro-brolladors").value || 0),
        efectes: Number(document.getElementById("s-piro-efectes").value || 0)
    };
}

function validatePiroReserva(reserva, available) {
    return Object.entries(reserva).every(([key, value]) => Number(value || 0) <= Number(available[key] || 0));
}

function cambiarEstatTasca(index) {
    state.tasques[index].estat = state.tasques[index].estat === "feta" ? "oberta" : "feta";
    renderAll();
}

// Función deprecated - ya no se usa en la UI
function sumarAssaig(index) {
    console.log("sumarAssaig: función deprecated");
}

function openTabalerModal() {
    // Función deprecated - ya no se usa en la UI
    console.log("openTabalerModal: función deprecated");
}

function editarTabaler(index) {
    // Función deprecated - ya no se usa en la UI
    console.log("editarTabaler: función deprecated");
}

function eliminarTasca(index) {
    const task = state.tasques[index];
    if (!task || !confirmDelete(task.titol)) return;
    state.tasques.splice(index, 1);
    renderAll();
}

function openTaskModal() {
    document.getElementById("modal-tasca-title").innerText = "Nova tasca";
    document.getElementById("form-tasca").reset();
    document.getElementById("t-index").value = "";
    toggleModal("modal-tasca");
}

function openSortidaModal() {
    document.getElementById("modal-sortida-title").innerText = "Gestió de sortides";
    document.getElementById("form-sortida").reset();
    document.getElementById("s-index").value = "";
    document.getElementById("lista-sortides-modal").innerHTML = renderSortidesModalList();
    document.getElementById("form-sortida-container").style.display = "none";
    document.querySelector(".sortides-list-container").style.display = "block";
    toggleModal("modal-sortida");
}

function showNovaSortidaForm() {
    document.getElementById("form-sortida-title").innerText = "Nova sortida";
    document.getElementById("form-sortida").reset();
    document.getElementById("s-index").value = "";
    document.querySelector(".sortides-list-container").style.display = "none";
    document.getElementById("form-sortida-container").style.display = "block";
}

function hideSortidaForm() {
    document.getElementById("form-sortida").reset();
    document.getElementById("s-index").value = "";
    document.getElementById("lista-sortides-modal").innerHTML = renderSortidesModalList();
    document.getElementById("form-sortida-container").style.display = "none";
    document.querySelector(".sortides-list-container").style.display = "block";
}

function renderSortidesModalList() {
    if (!state.sortides.length) return '<p class="small-text">No hi ha sortides creades.</p>';
    return state.sortides.map((sortida, index) => `
        <div class="sortida-item-modal">
            <div class="sortida-info">
                <strong>${escapeHtml(sortida.nom)}</strong>
                <small>${formatDate(sortida.data)} · ${escapeHtml(sortida.lloc)}</small>
            </div>
            <div class="sortida-actions">
                <button type="button" class="btn-small" onclick="editarSortidaModal(${index})" aria-label="Editar ${escapeAttr(sortida.nom)}" title="Editar"><i class="fas fa-pen"></i></button>
                <button type="button" class="btn-small btn-danger" onclick="eliminarSortidaModal(${index})" aria-label="Eliminar ${escapeAttr(sortida.nom)}" title="Eliminar"><i class="fas fa-trash"></i></button>
            </div>
        </div>
    `).join("");
}

function editarSortidaModal(index) {
    const sortida = state.sortides[index];
    document.getElementById("form-sortida-title").innerText = "Editar sortida";
    document.getElementById("s-index").value = index;
    document.getElementById("s-nom").value = sortida.nom;
    document.getElementById("s-lloc").value = sortida.lloc;
    document.getElementById("s-data").value = sortida.data;
    document.getElementById("s-notes").value = sortida.notes || "";
    document.querySelector(".sortides-list-container").style.display = "none";
    document.getElementById("form-sortida-container").style.display = "block";
}

let sortidaPendentEliminarIndex = null;

function eliminarSortidaModal(index) {
    const sortida = state.sortides[index];
    if (!sortida) return;
    sortidaPendentEliminarIndex = index;
    document.getElementById('confirmar-eliminar-sortida-text').textContent =
        `Segur que vols eliminar «${sortida.nom}»? Aquesta acció no es pot desfer.`;
    document.getElementById('modal-confirmar-eliminar-sortida').style.display = 'flex';
}

function cancelarEliminarSortida() {
    document.getElementById('modal-confirmar-eliminar-sortida').style.display = 'none';
    sortidaPendentEliminarIndex = null;
}

function confirmarEliminarSortida() {
    const index = sortidaPendentEliminarIndex;
    const sortida = state.sortides[index];
    if (!sortida) {
        cancelarEliminarSortida();
        return;
    }

    adjustStockFromSortida(sortida, 1);
    state.sortides.splice(index, 1);
    cancelarEliminarSortida();
    document.getElementById("lista-sortides-modal").innerHTML = renderSortidesModalList();
    renderAll();
}

function getSelectedSortidaIndex() {
    return document.getElementById("sortida-gestio-select")?.value ?? "";
}

function seleccionarSortida(index) {
    const select = document.getElementById("sortida-gestio-select");
    if (!select || !state.sortides[index]) return;
    select.value = String(index);
    renderGestioSortida();
    document.getElementById("sortida-gestio-select")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function editarTasca(index) {
    const task = state.tasques[index];
    document.getElementById("modal-tasca-title").innerText = "Editar tasca";
    document.getElementById("t-index").value = index;
    document.getElementById("t-titulo").value = task.titol;
    document.getElementById("t-responsable").value = task.responsable || "";
    document.getElementById("t-prioritat").value = task.prioritat;
    document.getElementById("t-detall").value = task.detall || "";
    toggleModal("modal-tasca");
}

function eliminarReunio(index) {
    const meeting = state.reunions[index];
    if (!meeting || !confirmDelete(meeting.titol)) return;
    state.reunions.splice(index, 1);
    renderAll();
}

function arxivarReunio(index) {
    state.reunions[index].arxivada = true;
    renderAll();
}

function desarxivarReunio(index) {
    state.reunions[index].arxivada = false;
    renderAll();
}

function openReunionModal() {
    document.getElementById("modal-reunion-title").innerText = "Nova reunio";
    document.getElementById("form-reunion").reset();
    document.getElementById("r-index").value = "";
    toggleModal("modal-reunion");
}

function editarReunio(index) {
    const meeting = state.reunions[index];
    document.getElementById("modal-reunion-title").innerText = "Editar reunio";
    document.getElementById("r-index").value = index;
    document.getElementById("r-fecha").value = meeting.data;
    document.getElementById("r-titulo").value = meeting.titol;
    document.getElementById("r-acords").value = meeting.acords;
    document.getElementById("r-acta").value = meeting.acta || "";
    toggleModal("modal-reunion");
}

function eliminarSortida(index) {
    const trip = state.sortides[index];
    if (!trip || !confirmDelete(trip.nom)) return;
    adjustStockFromSortida(state.sortides[index], 1);
    state.sortides.splice(index, 1);
    renderAll();
}

function editarSortida(index) {
    const trip = state.sortides[index];
    document.getElementById("modal-sortida-title").innerText = "Editar sortida";
    document.getElementById("s-index").value = index;
    document.getElementById("s-nom").value = trip.nom;
    document.getElementById("s-lloc").value = trip.lloc;
    document.getElementById("s-data").value = trip.data;
    document.getElementById("s-estat").value = trip.estat;
    document.getElementById("s-notes").value = trip.notes || "";
    toggleModal("modal-sortida");
}

function openJuntaAuthModal() {
    document.getElementById("junta-password").value = "";
    document.getElementById("junta-auth-feedback").innerText = "";
    toggleModal("modal-junta-auth");
}

function openChangePasswordModal() {
    document.getElementById("old-password").value = "";
    document.getElementById("new-password").value = "";
    document.getElementById("change-password-feedback").innerText = "";
    toggleModal("modal-change-password");
}

function verifyJuntaPassword(password) {
    return password === state.juntaPassword;
}

function logoutJunta() {
    juntaAuthenticated = false;
    showTab("tab-sortides");
    showToast("Sessio tancada", "success");
}

function openVestuariAuthModal() {
    document.getElementById("vestuari-password").value = "";
    toggleModal("modal-vestuari-auth");
}

function verifyVestuariPassword(password) {
    return password === state.vestuariPassword;
}

function logoutVestuari() {
    vestuariAuthenticated = false;
    showTab("tab-sortides");
    showToast("Sessio vestuari tancada", "success");
}

function openReservaRobaModal(sortidaIndex) {
    document.getElementById("modal-reserva-roba-title").innerText = "Nova reserva de roba";
    document.getElementById("form-reserva-roba").reset();
    document.getElementById("rr-index").value = "";
    document.getElementById("rr-sortida-id").value = sortidaIndex;
    toggleModal("modal-reserva-roba");
}

function editarReservaRoba(index) {
    const reserva = state.reservesRoba[index];
    document.getElementById("modal-reserva-roba-title").innerText = "Editar reserva de roba";
    document.getElementById("rr-index").value = index;
    document.getElementById("rr-sortida-id").value = reserva.sortidaId;
    document.getElementById("rr-nom").value = reserva.nom;
    document.getElementById("rr-dalt-talla").value = reserva.daltTalla;
    document.getElementById("rr-dalt-estat").value = reserva.daltEstat;
    document.getElementById("rr-baix-talla").value = reserva.baixTalla;
    document.getElementById("rr-baix-estat").value = reserva.baixEstat;
    toggleModal("modal-reserva-roba");
}

function eliminarReservaRoba(index) {
    const reserva = state.reservesRoba[index];
    if (!reserva || !confirmDelete(reserva.nom)) return;
    state.reservesRoba.splice(index, 1);
    renderReservesRoba();
    renderAll();
}

function convertirReservaEnAssignacio(index) {
    const reserva = state.reservesRoba[index];
    if (!reserva) return;
    
    // Verificar si ya existe una asignación para esta persona
    const existingIndex = state.vestuariAssignacions.findIndex(
        item => item.nom.toLowerCase() === reserva.nom.toLowerCase()
    );
    
    const assignacioData = {
        nom: reserva.nom,
        daltTalla: reserva.daltTalla,
        daltEstat: reserva.daltEstat,
        baixTalla: reserva.baixTalla,
        baixEstat: reserva.baixEstat
    };
    
    if (existingIndex !== -1) {
        // Si ya existe, actualizar automáticamente
        state.vestuariAssignacions[existingIndex] = assignacioData;
        showToast("Assignació actualitzada correctament", "success");
    } else {
        // Si no existe, crear nueva
        state.vestuariAssignacions.push(assignacioData);
        showToast("Assignació creada correctament", "success");
    }
    
    renderAll();
}

let mapa = null;
let dibuixActual = null;
let puntsDibuix = [];

function inicialitzarMapa() {
    if (mapa) {
        mapa.remove();
    }
    
    // Coordenadas de La Pobla de Montornès (CP 43761) - centro aproximado
    const lat = 41.1426;
    const lng = 1.1262;
    
    mapa = L.map('mapa-bestiari').setView([lat, lng], 16);
    
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors'
    }).addTo(mapa);
    
    // Añadir evento de clic para dibujar
    mapa.on('click', function(e) {
        const latlng = e.latlng;
        puntsDibuix.push([latlng.lat, latlng.lng]);
        
        if (dibuixActual) {
            dibuixActual.addLatLng(latlng);
        } else {
            dibuixActual = L.polyline([latlng], {
                color: 'red',
                weight: 4,
                opacity: 0.7
            }).addTo(mapa);
        }
    });
    
    // Añadir evento de doble clic para terminar el dibujo
    mapa.on('dblclick', function() {
        if (dibuixActual && puntsDibuix.length > 1) {
            dibuixActual.closePath();
            dibuixActual = null;
            puntsDibuix = [];
        }
    });
    
    // Forzar invalidación del tamaño después de un pequeño delay
    setTimeout(() => {
        mapa.invalidateSize();
    }, 200);
}

function limpiarMapa() {
    if (dibuixActual) {
        mapa.removeLayer(dibuixActual);
        dibuixActual = null;
    }
    puntsDibuix = [];
}

function guardarRecorrido() {
    const sortidaIndex = document.getElementById('sortida-mapa-select').value;
    if (!sortidaIndex) {
        showToast('Selecciona una sortida primer', 'warning');
        return;
    }
    
    if (!dibuixActual || puntsDibuix.length < 2) {
        showToast('Dibuixa primer el recorregut al mapa', 'warning');
        return;
    }
    
    const trip = state.sortides[sortidaIndex];
    state.recorridosMapa[trip.nom] = [...puntsDibuix];
    saveState();
    showToast('Recorregut guardat correctament', 'success');
    limpiarMapa();
}

function carregarRecorrido() {
    const sortidaIndex = document.getElementById('sortida-mapa-select').value;
    if (!sortidaIndex) {
        limpiarMapa();
        return;
    }
    
    const trip = state.sortides[sortidaIndex];
    const recorrido = state.recorridosMapa[trip.nom];
    
    if (recorrido && recorrido.length > 0) {
        limpiarMapa();
        dibuixActual = L.polyline(recorrido, {
            color: 'red',
            weight: 4,
            opacity: 0.7
        }).addTo(mapa);
        puntsDibuix = [...recorrido];
    }
}

function copiarMapaWhatsApp() {
    const sortidaIndex = document.getElementById('sortida-mapa-select').value;
    if (!sortidaIndex) {
        showToast('Selecciona una sortida primer', 'warning');
        return;
    }
    
    const trip = state.sortides[sortidaIndex];
    const recorrido = state.recorridosMapa[trip.nom];
    
    if (!recorrido || recorrido.length < 2) {
        showToast('No hi ha recorregut guardat per aquesta sortida', 'warning');
        return;
    }
    
    // Capturar el mapa como imagen
    const mapaElement = document.getElementById('mapa-bestiari');
    
    showToast('Generant imatge del mapa...', 'info');
    
    html2canvas(mapaElement, {
        useCORS: true,
        allowTaint: true,
        logging: false
    }).then(canvas => {
        canvas.toBlob(blob => {
            const reader = new FileReader();
            reader.onload = function() {
                const imageData = reader.result;
                
                // Crear mensaje de texto con información
                const mensaje = `🗺️ Recorregut per a la sortida: ${trip.nom}\n📍 Lloc: ${trip.lloc}\n📅 Data: ${formatDate(trip.data)}\n\n[Imatge del mapa amb el recorregut]`;
                
                // Copiar el mensaje de texto
                navigator.clipboard.writeText(mensaje).then(() => {
                    showToast('Text copiat. Pega el missatge i afegeix la imatge del mapa manualment.', 'success');
                    
                    // Descargar la imagen automáticamente
                    const link = document.createElement('a');
                    link.download = `recorregut-${trip.nom.replace(/\s+/g, '-')}.png`;
                    link.href = imageData;
                    link.click();
                }).catch(() => {
                    showToast('Error al copiar el text', 'error');
                });
            };
            reader.readAsDataURL(blob);
        });
    }).catch(err => {
        console.error('Error al capturar el mapa:', err);
        showToast('Error al generar la imatge del mapa', 'error');
    });
}

function changeJuntaPassword(oldPassword, newPassword) {
    if (!verifyJuntaPassword(oldPassword)) {
        return { success: false, message: "Contrasenya actual incorrecta" };
    }
    if (newPassword.length < 4) {
        return { success: false, message: "La contrasenya ha de tenir al menys 4 caracters" };
    }
    state.juntaPassword = newPassword;
    saveState();
    return { success: true, message: "Contrasenya canviada correctament" };
}

function editarParticipantSortida(participantIndex) {
    const sortidaIndex = getSelectedSortidaIndex();
    const item = state.sortides[sortidaIndex].assistencia[participantIndex];
    document.getElementById("modal-participant-title").innerText = "Editar resposta de sortida";
    document.getElementById("ps-index").value = participantIndex;
    document.getElementById("ps-nom").value = item.nom;
    document.getElementById("ps-resposta").value = item.resposta;
    document.getElementById("ps-nens").value = item.nens;
    document.getElementById("ps-menjar").value = item.menjar || "";
    document.getElementById("ps-adult-acompanyants").value = (item.adultAcompanyants || []).join(", ");
    document.getElementById("ps-notes").value = (item.acompanyants || []).join(", ");
    toggleModal("modal-participant-sortida");
}

function eliminarParticipantSortida(participantIndex) {
    const sortidaIndex = getSelectedSortidaIndex();
    state.sortides[sortidaIndex].assistencia.splice(participantIndex, 1);
    renderAll();
    document.getElementById("sortida-gestio-select").value = String(sortidaIndex);
}

function editarRespostaForm(sortidaIndex, participantIndex) {
    const sortidaSelect = document.getElementById("sortida-gestio-select");
    if (sortidaSelect) {
        sortidaSelect.value = String(sortidaIndex);
    }
    editarParticipantSortida(participantIndex);
}

function eliminarRespostaForm(sortidaIndex, participantIndex) {
    const item = state.sortides[sortidaIndex]?.assistencia?.[participantIndex];
    if (!item || !confirmDelete(item.nom)) return;
    state.sortides[sortidaIndex].assistencia.splice(participantIndex, 1);
    renderAll();
}

function actualitzarPreguntaFormulari(questionId, text) {
    const cleanText = text.trim();
    const question = state.formulariPreguntes.find((item) => item.pregunta_id === questionId || item.id === questionId);
    if (!question) return;
    if (!cleanText) {
        renderPreguntesConfig();
        showToast("La pregunta no pot quedar buida.", "warning");
        return;
    }
    const duplicate = state.formulariPreguntes.some(
        (item) => (item.pregunta_id !== questionId && item.id !== questionId) && item.text.toLocaleLowerCase("ca") === cleanText.toLocaleLowerCase("ca")
    );
    if (duplicate) {
        renderPreguntesConfig();
        showToast("Aquesta pregunta ja existeix.", "warning");
        return;
    }
    question.text = cleanText;
    renderAll();
    queueRemoteSave(); // Sincronizar con Firebase
}

async function syncQuestionUpdateToPocketBase(question) {
    if (!PB_CONFIG.enabled) return;
    
    try {
        const authResponse = await fetch(
            buildPocketBaseUrl('/api/admins/auth-with-password'),
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    identity: PB_ADMIN_EMAIL,
                    password: PB_ADMIN_PASSWORD
                })
            }
        );
        
        if (authResponse.ok) {
            const authData = await authResponse.json();
            const token = authData.token;
            
            // Buscar el registro existente
            const filter = encodeURIComponent(`pregunta_id="${question.pregunta_id || question.id}"`);
            const listResponse = await fetch(
                buildPocketBaseUrl(`/api/collections/formulari_preguntes/records?filter=${filter}&perPage=1`),
                {
                    headers: {
                        'Authorization': `Bearer ${token}`
                    }
                }
            );
            
            if (listResponse.ok) {
                const listData = await listResponse.json();
                const existingRecord = listData.items?.[0];
                
                if (existingRecord) {
                    // Actualizar registro existente
                    const updateResponse = await fetch(
                        buildPocketBaseUrl(`/api/collections/formulari_preguntes/records/${existingRecord.id}`),
                        {
                            method: 'PATCH',
                            headers: {
                                'Content-Type': 'application/json',
                                'Authorization': `Bearer ${token}`
                            },
                            body: JSON.stringify({ text: question.text })
                        }
                    );
                    
                    if (updateResponse.ok) {
                        console.log("✓ Pregunta actualizada en PocketBase");
                    }
                }
            }
        }
    } catch (error) {
        console.error("Error actualizando pregunta en PocketBase:", error);
    }
}

function eliminarPreguntaFormulari(questionId) {
    const question = state.formulariPreguntes.find((item) => item.pregunta_id === questionId || item.id === questionId);
    if (!question) return;
    if (question.fixa) return;
    if (!confirmDelete(question.text)) return;

    state.formulariPreguntes = state.formulariPreguntes.filter((item) => item.pregunta_id !== questionId && item.id !== questionId);
    state.sortides.forEach((sortida) => {
        sortida.assistencia.forEach((item) => {
            if (item.extra) {
                delete item.extra[questionId];
            }
        });
    });
    renderAll();
    queueRemoteSave(); // Sincronizar con Firebase
}

async function syncQuestionDeleteToPocketBase(question) {
    if (!PB_CONFIG.enabled) return;
    
    try {
        const authResponse = await fetch(
            buildPocketBaseUrl('/api/admins/auth-with-password'),
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    identity: PB_ADMIN_EMAIL,
                    password: PB_ADMIN_PASSWORD
                })
            }
        );
        
        if (authResponse.ok) {
            const authData = await authResponse.json();
            const token = authData.token;
            
            // Buscar y eliminar el registro
            const filter = encodeURIComponent(`pregunta_id="${question.pregunta_id || question.id}"`);
            const listResponse = await fetch(
                buildPocketBaseUrl(`/api/collections/formulari_preguntes/records?filter=${filter}&perPage=1`),
                {
                    headers: {
                        'Authorization': `Bearer ${token}`
                    }
                }
            );
            
            if (listResponse.ok) {
                const listData = await listResponse.json();
                const existingRecord = listData.items?.[0];
                
                if (existingRecord) {
                    const deleteResponse = await fetch(
                        buildPocketBaseUrl(`/api/collections/formulari_preguntes/records/${existingRecord.id}`),
                        {
                            method: 'DELETE',
                            headers: {
                                'Authorization': `Bearer ${token}`
                            }
                        }
                    );
                    
                    if (deleteResponse.ok) {
                        console.log("✓ Pregunta eliminada de PocketBase");
                    }
                }
            }
        }
    } catch (error) {
        console.error("Error eliminando pregunta de PocketBase:", error);
    }
}

function addQuestionToForm(text, tipus) {
    const cleanText = text.trim();
    if (!cleanText) {
        showToast("Escriu una pregunta abans d'afegir-la.", "warning");
        return false;
    }
    const duplicate = state.formulariPreguntes.some(
        (question) => question.text.toLocaleLowerCase("ca") === cleanText.toLocaleLowerCase("ca")
    );
    if (duplicate) {
        showToast("Aquesta pregunta ja existeix i no s'ha duplicat.", "warning");
        return false;
    }
    
    const qId = createQuestionId(cleanText);
    const newQuestion = {
        id: qId,
        pregunta_id: qId, // Usar pregunta_id para PocketBase / compatibilidad
        text: cleanText,
        tipus: tipus || "text",
        requerida: false,
        fixa: false
    };
    
    state.formulariPreguntes.push(newQuestion);
    
    // Sincronizar con PocketBase si está habilitado
    if (PB_CONFIG.enabled) {
        syncQuestionToPocketBase(newQuestion);
    }
    
    return true;
}

// Función para sincronizar una pregunta individual con PocketBase
async function syncQuestionToPocketBase(question) {
    if (!PB_CONFIG.enabled) return;
    
    try {
        console.log("Sincronizando pregunta con PocketBase:", question.text);
        
        const authResponse = await fetch(
            buildPocketBaseUrl('/api/admins/auth-with-password'),
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    identity: PB_ADMIN_EMAIL,
                    password: PB_ADMIN_PASSWORD
                })
            }
        );
        
        if (authResponse.ok) {
            const authData = await authResponse.json();
            const token = authData.token;
            
            // Guardar en colección formulari_preguntes
            const response = await fetch(
                buildPocketBaseUrl('/api/collections/formulari_preguntes/records'),
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify(question)
                }
            );
            
            if (response.ok) {
                console.log("✓ Pregunta sincronizada con PocketBase:", question.text);
                showToast("Pregunta guardada en PocketBase", "success");
            } else {
                const errorText = await response.text();
                console.error("✗ Error sincronizando pregunta:", errorText);
                showToast("Error guardando en PocketBase", "error");
            }
        }
    } catch (error) {
        console.error("Error en sincronización individual:", error);
    }
}

function readDynamicFormResponse(prefix) {
    const data = {
        nom: "",
        resposta: "potser",
        nens: 0,
        menjar: "",
        notes: "",
        acompanyants: [],
        extra: {}
    };

    state.formulariPreguntes.forEach((question) => {
        const element = document.getElementById(`${prefix}-${question.id}`);
        if (!element) return;
        const value = question.tipus === "numero" ? Number(element.value || 0) : element.value;
        if (question.id in data) {
            data[question.id] = value;
        } else {
            data.extra[question.id] = value;
        }
    });

    data.nom = String(data.nom || "").trim();
    data.nens = Number(data.nens || 0);
    data.acompanyants = Array.from(document.querySelectorAll(`#${prefix}-acompanyants-list [data-companion-name]`))
        .map((input) => input.value.trim())
        .filter(Boolean);
    data.adultAcompanyants = Array.from(document.querySelectorAll(`#${prefix}-adult-acompanyants-list [data-adult-companion-name]`))
        .map((input) => input.value.trim())
        .filter(Boolean);
    data.updatedAt = new Date().toISOString();
    return data;
}

function addMemberIfMissing(name) {
    const cleanName = name.trim();
    if (!cleanName) return;
    const exists = state.membresColla.some((member) => member.toLocaleLowerCase("ca") === cleanName.toLocaleLowerCase("ca"));
    if (!exists) {
        state.membresColla.push(cleanName);
        state.membresColla.sort((a, b) => a.localeCompare(b, "ca"));
    }
}

function saveFormulariResposta(sortidaIndex, data) {
    const existingIndex = state.sortides[sortidaIndex].assistencia.findIndex(
        (item) => item.nom.toLocaleLowerCase("ca") === data.nom.toLocaleLowerCase("ca")
    );
    if (existingIndex >= 0) {
        state.sortides[sortidaIndex].assistencia[existingIndex] = data;
        return "updated";
    }
    state.sortides[sortidaIndex].assistencia.push(data);
    return "created";
}

function buildSortidaSummaryText(sortidaIndex) {
    if ((sortidaIndex !== "0" && !sortidaIndex) || !state.sortides[sortidaIndex]) {
        return "";
    }

    const trip = state.sortides[sortidaIndex];
    const si = trip.assistencia.filter((item) => item.resposta === "si");
    const no = trip.assistencia.filter((item) => item.resposta === "no");
    const potser = trip.assistencia.filter((item) => item.resposta === "potser");
    const adults = si.reduce((sum, item) => sum + countAdultAttendees(item), 0);
    const nens = trip.assistencia.reduce((sum, item) => sum + countChildAttendees(item), 0);
    const nomsAdults = si.flatMap((item) => [item.nom, ...(item.adultAcompanyants || [])].filter(Boolean));
    const nomsNens = si.flatMap((item) => item.acompanyants || []).filter(Boolean);

    return [
        `Sortida: ${trip.nom}`,
        `Lloc i data: ${trip.lloc} - ${formatDate(trip.data)}`,
        `Estat: ${trip.estat}`,
        "",
        `Venen (${adults} adults): ${nomsAdults.length ? nomsAdults.join(", ") : "ningú"}`,
        `No venen (${no.length}): ${no.length ? no.map((item) => item.nom).join(", ") : "ningú"}`,
        `Per confirmar (${potser.length}): ${potser.length ? potser.map((item) => item.nom).join(", ") : "ningú"}`,
        `Nens totals: ${nens}${nomsNens.length ? ` (${nomsNens.join(", ")})` : ""}`
    ].join("\n");
}

async function copiarResumSortida() {
    const sortidaIndex = getSelectedSortidaIndex();
    const text = buildSortidaSummaryText(sortidaIndex);
    if (!text) {
        showToast("Selecciona una sortida per copiar el resum.", "warning");
        return;
    }

    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            document.body.appendChild(textarea);
            textarea.select();
            document.execCommand("copy");
            textarea.remove();
        }
        showToast("Resum copiat. Ja el pots enganxar al WhatsApp.", "success");
    } catch {
        showToast("No s'ha pogut copiar el resum automaticament.", "error");
    }
}

function eliminarTabaler(index) {
    const member = state.tabalers[index];
    if (!member || !confirmDelete(member.nom)) return;
    state.tabalers.splice(index, 1);
    renderAll();
}

function updateVestuariStock(type, size, amount) {
    state.vestuariStock[type][size] = Math.max(0, (state.vestuariStock[type][size] || 0) + amount);
    renderAll();
}

function adjustStockFromAssignment(assignment, direction) {
    if (!assignment) return;

    const garments = [
        { type: "dalt", size: assignment.daltTalla, status: assignment.daltEstat },
        { type: "baix", size: assignment.baixTalla, status: assignment.baixEstat }
    ];

    garments.forEach((garment) => {
        if (!garment.size) return;
        if (garment.status !== "persona") return;

        const current = state.vestuariStock[garment.type][garment.size] || 0;
        state.vestuariStock[garment.type][garment.size] = Math.max(0, current + direction);
    });
}

function openVestuariModal() {
    document.getElementById("modal-vestuari-title").innerText = "Nova assignacio de vestuari";
    document.getElementById("form-vestuari").reset();
    document.getElementById("v-index").value = "";
    toggleModal("modal-vestuari");
}

function editarVestuari(index) {
    const item = state.vestuariAssignacions[index];
    document.getElementById("modal-vestuari-title").innerText = "Editar assignacio de vestuari";
    document.getElementById("v-index").value = index;
    document.getElementById("v-nom").value = item.nom;
    document.getElementById("v-dalt-talla").value = item.daltTalla || "";
    document.getElementById("v-dalt-estat").value = item.daltEstat || "guardarropa";
    document.getElementById("v-baix-talla").value = item.baixTalla || "";
    document.getElementById("v-baix-estat").value = item.baixEstat || "guardarropa";
    toggleModal("modal-vestuari");
}

function eliminarVestuari(index) {
    const item = state.vestuariAssignacions[index];
    if (!item || !confirmDelete(item.nom)) return;
    adjustStockFromAssignment(state.vestuariAssignacions[index], 1);
    state.vestuariAssignacions.splice(index, 1);
    renderAll();
}

function openTextBlocModal(target) {
    document.getElementById("tb-target").value = target;
    const config = {
        "ordre-dia": {
            title: "Editar ordre del dia propera reunio",
            value: state.agendaBase
        }
    };
    document.getElementById("modal-text-bloc-title").innerText = config[target].title;
    document.getElementById("tb-text").value = config[target].value;
    toggleModal("modal-text-bloc");
}

function openJuntaModal() {
    document.getElementById("modal-junta-title").innerText = "Nova persona de junta";
    document.getElementById("form-junta").reset();
    document.getElementById("j-index").value = "";
    toggleModal("modal-junta");
}

function editarJunta(index) {
    const person = state.junta[index];
    document.getElementById("modal-junta-title").innerText = "Editar persona de junta";
    document.getElementById("j-index").value = index;
    document.getElementById("j-nom").value = person.nom;
    document.getElementById("j-carrec").value = person.carrec;
    document.getElementById("j-funcions").value = person.funcions.join("\n");
    toggleModal("modal-junta");
}

function eliminarJunta(index) {
    const person = state.junta[index];
    if (!person || !confirmDelete(person.nom)) return;
    state.junta.splice(index, 1);
    renderAll();
}

function openDocumentModal() {
    document.getElementById("modal-document-title").innerText = "Nou document";
    document.getElementById("form-document").reset();
    document.getElementById("doc-index").value = "";
    document.getElementById("doc-data").value = new Date().toISOString().split("T")[0];
    document.getElementById("doc-arxiu").value = "";
    toggleModal("modal-document");
}

function editarDocument(index) {
    const doc = state.documents[index];
    document.getElementById("modal-document-title").innerText = "Editar document";
    document.getElementById("doc-index").value = index;
    document.getElementById("doc-titol").value = doc.titol;
    document.getElementById("doc-categoria").value = doc.categoria;
    document.getElementById("doc-data").value = doc.data;
    document.getElementById("doc-descripcio").value = doc.descripcio;
    document.getElementById("doc-arxiu").value = "";
    toggleModal("modal-document");
}

function eliminarDocument(index) {
    const doc = state.documents[index];
    if (!doc || !confirmDelete(doc.titol)) return;
    state.documents.splice(index, 1);
    renderAll();
}

function arxivarDocument(index) {
    const doc = state.documents[index];
    if (!doc) return;
    doc.arxivada = true;
    renderAll();
}

function desarxivarDocument(index) {
    const doc = state.documents[index];
    if (!doc) return;
    doc.arxivada = false;
    renderAll();
}

function eliminarArxiuDocument(index) {
    const doc = state.documents[index];
    if (!doc || !doc.nomArxiu) return;
    if (!confirm(`Segur que vols eliminar l'arxiu "${doc.nomArxiu}"?`)) return;
    doc.nomArxiu = null;
    doc.tipusArxiu = null;
    doc.contingutArxiu = null;
    renderAll();
}

function formatDate(value) {
    return new Date(`${value}T12:00:00`).toLocaleDateString("ca-ES", {
        day: "numeric",
        month: "short",
        year: "numeric"
    });
}

function formatCurrency(value) {
    return new Intl.NumberFormat("ca-ES", {
        style: "currency",
        currency: "EUR"
    }).format(value);
}

function formatPiroUsada(usada) {
    const labels = {
        carretilles: "carretilles",
        infantils: "infantils",
        brolladors: "brolladors",
        efectes: "fum/torxes"
    };
    const parts = Object.entries(labels)
        .map(([key, label]) => `${Number(usada?.[key] || 0)} ${label}`)
        .join(" · ");
    return parts;
}

function cargarPioSortidaSeleccionada() {
    const index = document.getElementById("piro-sortida-select").value;
    if (index === "") {
        document.getElementById("piro-sortida-carretilles").value = "";
        document.getElementById("piro-sortida-infantils").value = "";
        document.getElementById("piro-sortida-brolladors").value = "";
        document.getElementById("piro-sortida-efectes").value = "";
        document.getElementById("resultado-piro-sortida").innerText = "";
        return;
    }
    const trip = state.sortides[index];
    document.getElementById("piro-sortida-carretilles").value = trip.piroUsada?.carretilles || 0;
    document.getElementById("piro-sortida-infantils").value = trip.piroUsada?.infantils || 0;
    document.getElementById("piro-sortida-brolladors").value = trip.piroUsada?.brolladors || 0;
    document.getElementById("piro-sortida-efectes").value = trip.piroUsada?.efectes || 0;
    document.getElementById("resultado-piro-sortida").innerText = "";
}

function guardarPioSortida() {
    const index = document.getElementById("piro-sortida-select").value;
    if (index === "") {
        document.getElementById("resultado-piro-sortida").innerText = "Selecciona una sortida.";
        return;
    }

    const piroData = {
        carretilles: Number(document.getElementById("piro-sortida-carretilles").value || 0),
        infantils: Number(document.getElementById("piro-sortida-infantils").value || 0),
        brolladors: Number(document.getElementById("piro-sortida-brolladors").value || 0),
        efectes: Number(document.getElementById("piro-sortida-efectes").value || 0)
    };

    adjustStockFromSortida(state.sortides[index], 1);
    state.sortides[index].piroUsada = piroData;
    adjustStockFromSortida(state.sortides[index], -1);
    document.getElementById("resultado-piro-sortida").innerText = "Piro de la sortida actualitzada.";
    renderAll();
    document.getElementById("piro-sortida-select").value = String(index);
}

function handleAuthAction() {
    if (isFirebaseAuthenticated()) {
        logoutFirebase();
        return;
    }
    document.getElementById("auth-feedback").innerText = "";
    document.getElementById("form-auth").reset();
    toggleModal("modal-auth");
}

document.getElementById("form-reunion").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("r-index").value;
    const meetingData = {
        data: document.getElementById("r-fecha").value,
        titol: document.getElementById("r-titulo").value,
        acords: document.getElementById("r-acords").value,
        acta: document.getElementById("r-acta").value,
        arxivada: index === "" ? false : state.reunions[index].arxivada
    };
    if (index === "") {
        state.reunions.unshift(meetingData);
    } else {
        state.reunions[index] = meetingData;
    }
    event.target.reset();
    document.getElementById("r-index").value = "";
    document.getElementById("modal-reunion-title").innerText = "Nova reunio";
    toggleModal("modal-reunion");
    renderAll();
};

document.getElementById("form-tasca").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("t-index").value;
    const taskData = {
        titol: document.getElementById("t-titulo").value,
        responsable: document.getElementById("t-responsable").value,
        prioritat: document.getElementById("t-prioritat").value,
        detall: document.getElementById("t-detall").value,
        estat: "oberta"
    };
    if (index === "") {
        state.tasques.unshift(taskData);
    } else {
        taskData.estat = state.tasques[index].estat;
        state.tasques[index] = taskData;
    }
    event.target.reset();
    document.getElementById("t-index").value = "";
    document.getElementById("modal-tasca-title").innerText = "Nova tasca";
    toggleModal("modal-tasca");
    renderAll();
};

document.getElementById("form-junta").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("j-index").value;
    const personData = {
        nom: document.getElementById("j-nom").value,
        carrec: document.getElementById("j-carrec").value,
        color: "accent",
        funcions: document.getElementById("j-funcions").value
            .split("\n")
            .map((item) => item.trim())
            .filter(Boolean)
    };
    if (index === "") {
        state.junta.push(personData);
    } else {
        state.junta[index] = personData;
    }
    event.target.reset();
    document.getElementById("j-index").value = "";
    document.getElementById("modal-junta-title").innerText = "Nova persona de junta";
    toggleModal("modal-junta");
    renderAll();
};

const formExtra = document.getElementById("form-extra");
if (formExtra) {
    formExtra.onsubmit = (event) => {
        event.preventDefault();
        const extraId = document.getElementById("e-index").value;
        const names = document.getElementById("e-participants").value
            .split("\n")
            .map((name) => name.trim())
            .filter(Boolean);
        const maximNumeros = Math.max(1, Number(document.getElementById("e-maxim").value) || 1);

        let extra;
        if (extraId === "") {
            extra = {
                id: createExtraId(),
                titol: document.getElementById("e-titol").value.trim(),
                descripcio: document.getElementById("e-descripcio").value.trim(),
                maximNumeros,
                sortejat: false,
                tancat: false,
                participants: []
            };
            state.extras.push(extra);
        } else {
            extra = findExtra(extraId);
            if (!extra) return;
            extra.titol = document.getElementById("e-titol").value.trim();
            extra.descripcio = document.getElementById("e-descripcio").value.trim();
            extra.maximNumeros = maximNumeros;
        }

        const existingByName = new Map(extra.participants.map((participant) => [participant.nom.toLowerCase(), participant]));
        extra.participants = names.map((nom) => {
            const existing = existingByName.get(nom.toLowerCase());
            if (existing) {
                existing.nom = nom;
                return existing;
            }
            addMemberIfMissing(nom);
            return { id: createExtraId(), nom, preferit: null, assignat: null };
        });
        if (!extra.sortejat) {
            extra.participants.forEach((participant) => { participant.assignat = null; });
        } else {
            extra.participants.forEach((participant) => {
                if (participant.assignat > extra.maximNumeros) participant.assignat = null;
            });
        }

        event.target.reset();
        document.getElementById("e-index").value = "";
        document.getElementById("modal-extra-title").innerText = "Nou extra";
        toggleModal("modal-extra");
        renderAll();
    };
}

document.getElementById("form-document").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("doc-index").value;
    const fileInput = document.getElementById("doc-arxiu");
    
    const processDocument = (fileData) => {
        const docData = {
            id: index === "" ? Date.now() : state.documents[index].id,
            titol: document.getElementById("doc-titol").value,
            categoria: document.getElementById("doc-categoria").value,
            data: document.getElementById("doc-data").value,
            descripcio: document.getElementById("doc-descripcio").value,
            arxivada: index === "" ? false : state.documents[index].arxivada,
            nomArxiu: fileData ? fileData.nomArxiu : (state.documents[index]?.nomArxiu || null),
            tipusArxiu: fileData ? fileData.tipusArxiu : (state.documents[index]?.tipusArxiu || null),
            contingutArxiu: fileData ? fileData.contingutArxiu : (state.documents[index]?.contingutArxiu || null)
        };
        
        if (index === "") {
            state.documents.push(docData);
        } else {
            state.documents[index] = docData;
        }
        
        event.target.reset();
        document.getElementById("doc-index").value = "";
        document.getElementById("modal-document-title").innerText = "Nou document";
        toggleModal("modal-document");
        renderAll();
    };

    if (fileInput.files.length > 0) {
        const file = fileInput.files[0];
        const reader = new FileReader();
        
        reader.onload = function(e) {
            const fileData = {
                nomArxiu: file.name,
                tipusArxiu: file.type,
                contingutArxiu: e.target.result
            };
            processDocument(fileData);
        };
        
        reader.onerror = function() {
            showToast("Error al llegir l'arxiu", "error");
            processDocument(null);
        };
        
        reader.readAsDataURL(file);
    } else {
        processDocument(null);
    }
};

document.getElementById("form-sortida").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("s-index").value;
    const tripData = {
        nom: document.getElementById("s-nom").value,
        lloc: document.getElementById("s-lloc").value,
        data: document.getElementById("s-data").value,

        notes: document.getElementById("s-notes").value,
        piroUsada: index === "" 
            ? { carretilles: 0, infantils: 0, brolladors: 0, efectes: 0 }
            : state.sortides[index].piroUsada,
        assistencia: index === "" ? [] : state.sortides[index].assistencia
    };

    if (index === "") {
        state.sortides.push(tripData);
        // Enviar notificación para nueva salida
        sendSortidaNotification(tripData);
    } else {
        state.sortides[index] = tripData;
    }

    event.target.reset();
    document.getElementById("s-index").value = "";
    document.getElementById("lista-sortides-modal").innerHTML = renderSortidesModalList();
    document.getElementById("form-sortida-container").style.display = "none";
    document.querySelector(".sortides-list-container").style.display = "block";
    renderAll();
};

document.getElementById("sortida-gestio-select").onchange = () => {
    renderGestioSortida();
};

document.getElementById("piro-sortida-select").onchange = () => {
    cargarPioSortidaSeleccionada();
};

document.getElementById("formulari-sortida-select").onchange = () => {
    document.getElementById("formulari-feedback").innerText = "";
};

// Event listener para form-tabaler - eliminado (ya no se usa en la UI)
// document.getElementById("form-tabaler").onsubmit = (event) => { ... };

document.getElementById("form-vestuari").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("v-index").value;
    const data = {
        nom: document.getElementById("v-nom").value,
        daltTalla: document.getElementById("v-dalt-talla").value,
        daltEstat: document.getElementById("v-dalt-estat").value,
        baixTalla: document.getElementById("v-baix-talla").value,
        baixEstat: document.getElementById("v-baix-estat").value
    };
    if (index === "") {
        adjustStockFromAssignment(data, -1);
        state.vestuariAssignacions.push(data);
    } else {
        adjustStockFromAssignment(state.vestuariAssignacions[index], 1);
        adjustStockFromAssignment(data, -1);
        state.vestuariAssignacions[index] = data;
    }
    event.target.reset();
    document.getElementById("v-index").value = "";
    document.getElementById("modal-vestuari-title").innerText = "Nova assignacio de vestuari";
    toggleModal("modal-vestuari");
    renderAll();
};

document.getElementById("form-sortida-public").onsubmit = (event) => {
    event.preventDefault();
    const sortidaIndex = document.getElementById("formulari-sortida-select").value;
    const feedback = document.getElementById("formulari-feedback");
    const data = readDynamicFormResponse("form");
    const name = data.nom;

    if (!sortidaIndex && sortidaIndex !== "0") {
        feedback.innerText = "Selecciona una sortida abans d'enviar.";
        return;
    }
    if (!name) {
        feedback.innerText = "Escriu el teu nom.";
        return;
    }

    const alreadyAnswered = state.sortides[sortidaIndex].assistencia.some(
        (item) => item.nom.toLocaleLowerCase("ca") === name.toLocaleLowerCase("ca")
    );
    if (alreadyAnswered && !window.confirm(`${name} ja ha respost a aquesta sortida. Vols actualitzar la resposta?`)) {
        return;
    }

    addMemberIfMissing(name);
    const result = saveFormulariResposta(sortidaIndex, data);
    const selectedSortida = sortidaIndex;
    event.target.reset();
    document.getElementById("formulari-sortida-select").value = selectedSortida;
    feedback.innerText = result === "updated"
        ? "Ja havies respost: resposta actualitzada. Gracies!"
        : "Resposta enviada. Gracies!";
    renderAll();
    document.getElementById("formulari-sortida-select").value = selectedSortida;
};

document.getElementById("form-config-formulari").onsubmit = (event) => {
    event.preventDefault();
    const input = document.getElementById("nova-pregunta-formulari");
    const typeSelect = document.getElementById("nova-pregunta-tipus");
    if (addQuestionToForm(input.value, typeSelect.value)) {
        input.value = "";
        typeSelect.value = "text";
        renderAll();
        queueRemoteSave(); // Sincronizar con Firebase
        showToast("Pregunta afegida al formulari.", "success");
    }
};

// Verificar que los elementos existan antes de asignar event listeners
const respostesFormSortidaSelect = document.getElementById("respostes-form-sortida-select");
if (respostesFormSortidaSelect) {
    respostesFormSortidaSelect.onchange = () => {
        renderRespostesForm();
    };
}

const formJuntaAuth = document.getElementById("form-junta-auth");
if (formJuntaAuth) {
    formJuntaAuth.onsubmit = (event) => {
        event.preventDefault();
        const password = document.getElementById("junta-password").value;
        const feedback = document.getElementById("junta-auth-feedback");

        if (verifyJuntaPassword(password)) {
            juntaAuthenticated = true;
            toggleModal("modal-junta-auth");
            showTab("tab-junta");
            showToast("Accés concedit", "success");
        } else {
            feedback.innerText = "Contrasenya incorrecta";
            feedback.style.color = "var(--color-error)";
        }
    };
}

const formVestuariAuth = document.getElementById("form-vestuari-auth");
if (formVestuariAuth) {
    formVestuariAuth.onsubmit = (event) => {
        event.preventDefault();
        const password = document.getElementById("vestuari-password").value;

        if (verifyVestuariPassword(password)) {
            vestuariAuthenticated = true;
            toggleModal("modal-vestuari-auth");
            showTab("tab-vestuari");
            showToast("Accés a vestuari concedit", "success");
        } else {
            showToast("Contrasenya incorrecta", "error");
        }
    };
}

const formReservaRoba = document.getElementById("form-reserva-roba");
if (formReservaRoba) {
    formReservaRoba.onsubmit = (event) => {
        event.preventDefault();
        const index = document.getElementById("rr-index").value;
        const sortidaId = document.getElementById("rr-sortida-id").value;
        const reservaData = {
            sortidaId: sortidaId,
            nom: document.getElementById("rr-nom").value,
            daltTalla: document.getElementById("rr-dalt-talla").value,
            daltEstat: document.getElementById("rr-dalt-estat").value,
            baixTalla: document.getElementById("rr-baix-talla").value,
            baixEstat: document.getElementById("rr-baix-estat").value
        };

        if (index === "") {
            state.reservesRoba.push(reservaData);
        } else {
            state.reservesRoba[index] = reservaData;
        }

        event.target.reset();
        document.getElementById("rr-index").value = "";
        document.getElementById("rr-sortida-id").value = "";
        toggleModal("modal-reserva-roba");
        renderReservesRoba();
        renderAll();
    };
}

const reservaSortidaSelect = document.getElementById("reserva-sortida-select");
if (reservaSortidaSelect) {
    reservaSortidaSelect.onchange = () => {
        renderReservesRoba();
    };
}

const formChangePassword = document.getElementById("form-change-password");
if (formChangePassword) {
    formChangePassword.onsubmit = (event) => {
        event.preventDefault();
        const oldPassword = document.getElementById("old-password").value;
        const newPassword = document.getElementById("new-password").value;
        const feedback = document.getElementById("change-password-feedback");
        
        const result = changeJuntaPassword(oldPassword, newPassword);
        
        if (result.success) {
            toggleModal("modal-change-password");
            showToast(result.message, "success");
        } else {
            feedback.innerText = result.message;
            feedback.style.color = "var(--color-error)";
        }
    };
}

const sortidaMapaSelect = document.getElementById("sortida-mapa-select");
if (sortidaMapaSelect) {
    sortidaMapaSelect.onchange = () => {
        carregarRecorrido();
    };
}

document.getElementById("form-participant-sortida").onsubmit = (event) => {
    event.preventDefault();
    const sortidaIndex = getSelectedSortidaIndex();
    const participantIndex = document.getElementById("ps-index").value;
    const data = {
        nom: document.getElementById("ps-nom").value,
        resposta: document.getElementById("ps-resposta").value,
        nens: Number(document.getElementById("ps-nens").value || 0),
        menjar: document.getElementById("ps-menjar").value,
        notes: participantIndex === "" ? "" : state.sortides[sortidaIndex].assistencia[participantIndex]?.notes || "",
        adultAcompanyants: document.getElementById("ps-adult-acompanyants").value.split(",").map((name) => name.trim()).filter(Boolean),
        acompanyants: document.getElementById("ps-notes").value.split(",").map((name) => name.trim()).filter(Boolean),
        extra: participantIndex === "" ? {} : (state.sortides[sortidaIndex].assistencia[participantIndex]?.extra || {})
    };
    addMemberIfMissing(data.nom);
    if (participantIndex === "") {
        state.sortides[sortidaIndex].assistencia.push(data);
    } else {
        state.sortides[sortidaIndex].assistencia[participantIndex] = data;
    }
    event.target.reset();
    document.getElementById("ps-index").value = "";
    document.getElementById("modal-participant-title").innerText = "Nova resposta de sortida";
    toggleModal("modal-participant-sortida");
    renderAll();
    document.getElementById("sortida-gestio-select").value = String(sortidaIndex);
};

document.getElementById("form-text-bloc").onsubmit = (event) => {
    event.preventDefault();
    const target = document.getElementById("tb-target").value;
    const text = document.getElementById("tb-text").value.trim();
    if (target === "ordre-dia") {
        state.agendaBase = text;
    }
    event.target.reset();
    document.getElementById("tb-target").value = "";
    document.getElementById("modal-text-bloc-title").innerText = "Editar text";
    toggleModal("modal-text-bloc");
    renderAll();
};

// Event listener para formulario de autenticación - se ejecuta cuando el DOM esté listo
document.addEventListener('DOMContentLoaded', function() {
    const formAuth = document.getElementById("form-auth");
    if (formAuth) {
        formAuth.onsubmit = async (event) => {
            event.preventDefault();
            const feedback = document.getElementById("auth-feedback");
            feedback.innerText = "Iniciant sessio...";
            try {
                // Verificar que Firebase esté inicializado
                if (!firebaseAuth) {
                    throw new Error("Firebase no está inicializado. Por favor recarga la página.");
                }
                
                await loginFirebase(
                    document.getElementById("auth-email").value,
                    document.getElementById("auth-password").value
                );
                feedback.innerText = "Sessio iniciada.";
                toggleModal("modal-auth");
                showToast("Sessio iniciada correctament.", "success");
            } catch (error) {
                feedback.innerText = "No s'ha pogut iniciar sessio.";
                showToast("No s'ha pogut iniciar sessio.", "error");
                setSyncStatus("error", `Auth Firebase: ${error.message}`);
                console.error("Error completo:", error);
            }
        };
    }
});

document.getElementById("form-bestia").onsubmit = (event) => {
    event.preventDefault();
    const index = document.getElementById("b-index").value;
    const data = {
        nom: document.getElementById("b-nom").value,
        poblacio: document.getElementById("b-poblacio").value,
        feina: document.getElementById("b-feina").value,
        contacteNom: document.getElementById("b-contacte-nom").value,
        contacteTelefon: document.getElementById("b-contacte-telefon").value
    };
    if (index === "") {
        state.bestiari.push(data);
    } else {
        state.bestiari[index] = data;
    }
    event.target.reset();
    document.getElementById("b-index").value = "";
    document.getElementById("modal-bestia-title").innerText = "Nou contacte bestiari";
    toggleModal("modal-bestia");
    renderAll();
};

function formatTextBlock(text) {
    return (text || "")
        .split("\n")
        .map((line) => line.trim())
        .join("<br>");
}

function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
}

function escapeAttr(value) {
    return escapeHtml(value)
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

window.onclick = (event) => {
    document.querySelectorAll(".modal").forEach((modal) => {
        if (event.target === modal) {
            modal.style.display = "none";
        }
    });
};

// Función para cargar preguntas desde PocketBase
async function loadQuestionsFromPocketBase() {
    if (!PB_CONFIG.enabled) return;
    
    try {
        const authResponse = await fetch(
            buildPocketBaseUrl('/api/admins/auth-with-password'),
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    identity: PB_ADMIN_EMAIL,
                    password: PB_ADMIN_PASSWORD
                })
            }
        );
        
        if (authResponse.ok) {
            const authData = await authResponse.json();
            const token = authData.token;
            
            const response = await fetch(
                buildPocketBaseUrl('/api/collections/formulari_preguntes/records'),
                {
                    headers: {
                        'Authorization': `Bearer ${token}`
                    }
                }
            );
            
            if (response.ok) {
                const data = await response.json();
                const questions = data.items || [];
                
                if (questions.length > 0) {
                    console.log("Cargando preguntas desde PocketBase:", questions.length);
                    // Mapear pregunta_id a id para compatibilidad
                    state.formulariPreguntes = questions.map(q => ({
                        id: q.pregunta_id || q.id,
                        pregunta_id: q.pregunta_id || q.id,
                        text: q.text,
                        tipus: q.tipus,
                        requerida: q.requerida,
                        fixa: q.fixa
                    }));
                    renderAll();
                } else {
                    console.log("No hay preguntas en PocketBase, usando las locales");
                    // Si no hay preguntas en PocketBase, guardar las iniciales
                    await saveInitialQuestionsToPocketBase();
                }
            }
        }
    } catch (error) {
        console.error("Error cargando preguntas desde PocketBase:", error);
    }
}

// Función para guardar las preguntas iniciales en PocketBase
async function saveInitialQuestionsToPocketBase() {
    if (!PB_CONFIG.enabled) return;
    
    try {
        const authResponse = await fetch(
            buildPocketBaseUrl('/api/admins/auth-with-password'),
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    identity: PB_ADMIN_EMAIL,
                    password: PB_ADMIN_PASSWORD
                })
            }
        );
        
        if (authResponse.ok) {
            const authData = await authResponse.json();
            const token = authData.token;
            
            // Convertir preguntas al formato de PocketBase
            const questionsToSave = defaultData.formulariPreguntes.map(q => ({
                pregunta_id: q.id,
                text: q.text,
                tipus: q.tipus,
                requerida: q.requerida,
                fixa: q.fixa
            }));
            
            for (const question of questionsToSave) {
                await fetch(
                    buildPocketBaseUrl('/api/collections/formulari_preguntes/records'),
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${token}`
                        },
                        body: JSON.stringify(question)
                    }
                );
            }
            
            console.log("Preguntas iniciales guardadas en PocketBase");
        }
    } catch (error) {
        console.error("Error guardando preguntas iniciales:", error);
    }
}

try {
    initializeFirebase();
    updateAuthStatus();
    initializeNotificationButton();
    renderAll({ persist: false });
    // Inicializar calendario de Tabals y recordatorios de ensayos
    if (document.getElementById('tabals-calendari')) {
        renderCalendar();
        renderAssajosList();
    }
    syncReminderToggleUI();
    checkAssaigReminders();
    // Comprobar recordatorios cada 30 minutos mientras la aplicación está abierta
    setInterval(checkAssaigReminders, 1800000);
} catch (error) {
    console.error("Error al inicializar la aplicación:", error);
}
