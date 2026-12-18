const DATABASE_NAME = "zerocode-chat-attachments";
const DATABASE_VERSION = 1;
const STORE_NAME = "attachments";

let databasePromise: Promise<IDBDatabase> | null = null;

// Guest attachments are intentionally memory-only and disappear with this page session.
const guestAttachments = new Map<string, Blob>();
const isGuestOwner = (owner: string) => owner.startsWith("guest:");

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("Le stockage local des pièces jointes n'est pas disponible dans ce navigateur."));
  }

  if (!databasePromise) {
    databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME);
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("Impossible d'ouvrir le stockage local."));
      request.onblocked = () => reject(new Error("Le stockage local est bloqué par un autre onglet."));
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });
  }

  return databasePromise!;
}

export async function clearGuestAttachments(): Promise<void> {
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const request = transaction.objectStore(STORE_NAME).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (typeof cursor.key === "string" && cursor.key.startsWith("guest:")) cursor.delete();
      cursor.continue();
    };
    request.onerror = () => reject(request.error ?? new Error("Impossible de nettoyer les anciens fichiers invités."));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Impossible de nettoyer les anciens fichiers invités."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Nettoyage des anciens fichiers invités annulé."));
  });
}

export async function saveAttachment(owner: string, id: string, content: Blob): Promise<void> {
  if (isGuestOwner(owner)) {
    guestAttachments.set(owner + ":" + id, content);
    return;
  }
  const database = await openDatabase();

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).put(content, owner + ":" + id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Impossible d'enregistrer la pièce jointe."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Enregistrement de la pièce jointe annulé."));
  });
}

export async function readAttachment(owner: string, id: string): Promise<Blob | null> {
  if (isGuestOwner(owner)) return guestAttachments.get(owner + ":" + id) ?? null;
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).get(owner + ":" + id);
    request.onsuccess = () => resolve(request.result instanceof Blob ? request.result : null);
    request.onerror = () => reject(request.error ?? new Error("Impossible de lire la pièce jointe."));
  });
}

export async function removeAttachment(owner: string, id: string): Promise<void> {
  if (isGuestOwner(owner)) {
    guestAttachments.delete(owner + ":" + id);
    return;
  }
  const database = await openDatabase();

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).delete(owner + ":" + id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Impossible de supprimer la pièce jointe."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Suppression de la pièce jointe annulée."));
  });
}

export async function removeAttachments(owner: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  if (isGuestOwner(owner)) {
    for (const id of ids) guestAttachments.delete(owner + ":" + id);
    return;
  }
  const database = await openDatabase();

  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    for (const id of ids) store.delete(owner + ":" + id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Impossible de supprimer les pièces jointes."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Suppression des pièces jointes annulée."));
  });
}
