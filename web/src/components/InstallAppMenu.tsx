import { useEffect, useState } from "react";
import { Download, Smartphone, X, Check } from "lucide-react";

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

export default function InstallAppMenu() {
  const [open, setOpen] = useState(false);
  const [installEvent, setInstallEvent] = useState<InstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const standalone = window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    setInstalled(standalone);
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as InstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setInstallEvent(null);
      setMessage("ZeroCode est installé sur cet appareil.");
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  async function install() {
    if (installed) {
      setMessage("ZeroCode est déjà installé.");
      return;
    }
    if (installEvent) {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;
      setInstallEvent(null);
      setOpen(false);
      setMessage(choice.outcome === "accepted"
        ? "Installation lancée."
        : "Installation annulée.");
      return;
    }
    setMessage(/iPad|iPhone|iPod/.test(navigator.userAgent)
      ? "Sur iPhone/iPad : ouvre Partager, puis « Sur l’écran d’accueil »."
      : "Si ton navigateur le permet, ouvre son menu ⋮ puis « Installer l’application » ou « Ajouter à l’écran d’accueil ».");
  }

  return <div className="pwa-install">
    <button type="button" className="pwa-install-trigger" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { setOpen(value => !value); setMessage(""); }} title="Installer ZeroCode comme application">
      {installed ? <Check size={15}/> : <Smartphone size={15}/>}
      <span>{installed ? "Installée" : "Installer"}</span>
    </button>
    {open && <div className="pwa-install-popover" role="dialog" aria-label="Installation de ZeroCode">
      <div className="pwa-install-heading"><div><b>ZeroCode sur ton appareil</b><small>Une expérience comme une application.</small></div>
        <button type="button" aria-label="Fermer" onClick={() => setOpen(false)}><X size={15}/></button>
      </div>
      <button type="button" className="pwa-install-action" onClick={() => void install()} disabled={installed}>
        {installed ? <Check size={16}/> : <Download size={16}/>}
        {installed ? "Application déjà installée" : "Installer comme app"}
      </button>
      {message && <p className="pwa-install-message" role="status">{message}</p>}
      <button type="button" className="pwa-install-cancel" onClick={() => { setOpen(false); setMessage(""); }}>Annuler</button>
    </div>}
  </div>;
}
