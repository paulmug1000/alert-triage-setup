import { Html, Head, Main, NextScript } from "next/document";

export default function Document() {
  return (
    <Html lang="en">
      <Head>
        <link rel="icon" type="image/png" href="/pulsefavicon.png" />
        <link rel="apple-touch-icon" href="/pulsefavicon.png" />
        <link rel="manifest" href="/manifest.json" />
        <meta name="theme-color" content="#0047AB" />
        <meta name="description" content="Pulse - the agency finance dashboard" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="Pulse" />
        <meta property="og:title" content="Pulse" />
        <meta property="og:description" content="The agency finance dashboard" />
        <meta name="twitter:card" content="summary" />
        <meta name="twitter:title" content="Pulse" />
        <meta name="twitter:description" content="The agency finance dashboard" />
        <style
          dangerouslySetInnerHTML={{
            __html: `html, body, *, *::before, *::after { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; } @keyframes pulse-prepaint-spin { to { transform: rotate(360deg); } }`,
          }}
        />
      </Head>
      <body style={{ margin: 0, padding: 0, background: "#ffffff", WebkitTextSizeAdjust: "100%", textSizeAdjust: "100%" }}>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var c=window.Capacitor;var isNative=Boolean(c&&((typeof c.isNativePlatform==="function"&&c.isNativePlatform())||c.platform==="ios"||c.platform==="android"));if(!isNative)return;if(window.localStorage.getItem("pulse_mobile_biometric_enabled")!=="true")return;document.documentElement.style.backgroundColor="#0047AB";document.body.style.backgroundColor="#0047AB";var sb=c.Plugins&&c.Plugins.StatusBar;if(sb){if(typeof sb.setBackgroundColor==="function"){try{sb.setBackgroundColor({color:"#0047AB"});}catch(e){}}if(typeof sb.setStyle==="function"){try{sb.setStyle({style:"DARK"});}catch(e){}}}var d=document.createElement("div");d.id="pulse-prepaint-lock-cover";d.setAttribute("role","status");d.setAttribute("aria-live","polite");d.style.cssText="position:fixed;inset:0;z-index:99998;background:#0047AB;color:#ffffff;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:2rem 1.5rem;text-align:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;";d.innerHTML='<img src="/pulselogo-transparent.png" alt="Pulse" width="1024" height="410" style="display:block;margin:0 auto 1.25rem auto;max-height:56px;max-width:185px;width:auto;height:auto;" /><div aria-hidden="true" style="width:26px;height:26px;border-radius:999px;border:3px solid rgba(255,255,255,0.28);border-top-color:#ffffff;animation:pulse-prepaint-spin 0.8s linear infinite;margin-bottom:1rem;"></div><div style="font-size:1rem;font-weight:500;opacity:0.95;">Unlocking Pulse...</div>';document.body.appendChild(d);}catch(e){}})();`,
          }}
        />
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
