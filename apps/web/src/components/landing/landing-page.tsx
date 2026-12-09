import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";

import { AutoprIcon, AutoprWordmark } from "#/components/icons/autopr-logo";
import { Mascot, useMascotEyes } from "#/components/landing/mascot";

const signInHref = "/api/auth/sign-in?returnTo=%2Fdashboard";
const sourceHref = "https://github.com/shujanshaikh/autopr";

function landingSrcSet(name: string, widths: number[]) {
  return widths.map((width) => `/images/landing/${name}-${width}.avif ${width}w`).join(", ");
}

function Header() {
  return (
    <header className="lp-header">
      <a href="#top" className="lp-wordmark" aria-label="Autopr home">
        <AutoprIcon className="lp-wordmark-icon" />
        <AutoprWordmark className="lp-wordmark-text" />
      </a>
      <nav className="lp-nav" aria-label="Primary">
        <a href="#how">How it works</a>
        <a href={sourceHref}>GitHub</a>
        <a href={signInHref}>Sign in</a>
      </nav>
      <a href={signInHref} className="lp-btn lp-btn-white lp-btn-sm">
        Start with a repo
      </a>
    </header>
  );
}

function Hero() {
  return (
    <section className="lp-hero">
      <h1 className="lp-h1">
        Close the laptop.
        <br />
        The work keeps going.
      </h1>
      <p className="lp-lede">
        Autopr is a coding agent that runs on its own cloud computer. Describe a change, go outside, and come back to a pull request.
      </p>
      <div className="lp-ctas">
        <a href={signInHref} className="lp-btn">
          Start with a repo
        </a>
        <a href={sourceHref} className="lp-btn lp-btn-white">
          Read the source
        </a>
      </div>
      <div className="lp-stage">
        <div className="lp-perch">
          <Mascot />
        </div>
        <div className="lp-window">
          <picture>
            <source
              type="image/avif"
              srcSet={landingSrcSet("app-thread", [1200, 1920, 2400])}
              sizes="(max-width: 700px) 161vw, min(74vw, 1500px)"
            />
            <img
              src="/images/landing/app-thread.webp"
              alt="An Autopr thread. The agent has rate limited an upload endpoint, tested it and opened pull request 214. The diff is open beside the conversation."
              width={2400}
              height={1500}
            />
          </picture>
        </div>
      </div>
    </section>
  );
}

function Walk() {
  return (
    <section id="how" className="lp-scene lp-walk">
      <div className="lp-scene-text">
        <h2 className="lp-h2">You go for a walk.</h2>
        <p>Autopr reads your code, writes the change and runs the tests on its own computer.</p>
      </div>
      <div className="lp-stage">
        <div className="lp-perch">
          <Mascot accessory="glasses" />
        </div>
        <div className="lp-window">
          <picture>
            <source type="image/avif" srcSet={landingSrcSet("app-steps", [848, 1272, 1696])} sizes="(max-width: 899px) 92vw, 55vw" />
            <img
              src="/images/landing/app-steps.webp"
              alt="A thread listing the files the agent read and edited, the tests it ran and the pull request it opened."
              width={1696}
              height={1280}
              loading="lazy"
            />
          </picture>
        </div>
      </div>
    </section>
  );
}

function Lunch() {
  return (
    <section className="lp-scene lp-lunch">
      <div className="lp-scene-text">
        <h2 className="lp-h2">You get lunch.</h2>
        <p>It opens your app in a real browser and clicks around until it’s sure the change works.</p>
      </div>
      <div className="lp-stage">
        <div className="lp-perch">
          <Mascot accessory="hardHat" />
        </div>
        <div className="lp-window">
          <picture>
            <source
              type="image/avif"
              media="(max-width: 899px)"
              srcSet={landingSrcSet("app-browser-small", [800, 1200, 1600])}
              sizes="92vw"
              width={1600}
              height={900}
            />
            <source type="image/avif" srcSet={landingSrcSet("app-browser", [1200, 1800, 2400])} sizes="63vw" />
            <source media="(max-width: 899px)" srcSet="/images/landing/app-browser-small.webp" width={1600} height={900} />
            <img
              src="/images/landing/app-browser.webp"
              alt="The agent using a lunch shop’s checkout in its own browser, about to press Pay."
              width={2400}
              height={1200}
              loading="lazy"
            />
          </picture>
        </div>
      </div>
    </section>
  );
}

function Sunset({ ref }: { ref: RefObject<HTMLElement | null> }) {
  return (
    <section ref={ref} className="lp-scene lp-sunset">
      <div className="lp-scene-text">
        <h2 className="lp-h2">You watch the sunset.</h2>
        <p>Your phone has the same live threads. The pull request is ready whenever you want to look.</p>
      </div>
      <div className="lp-stage">
        <div className="lp-perch">
          <Mascot accessory="sunglasses" />
        </div>
        <div className="lp-window">
          <picture>
            <source type="image/avif" srcSet={landingSrcSet("app-phone", [585, 780])} sizes="min(274px, 72vw - 22px)" />
            <img
              src="/images/landing/app-phone.webp"
              alt="The finished thread on a phone, saying the tests pass and pull request 214 is open."
              width={780}
              height={1688}
              loading="lazy"
            />
          </picture>
        </div>
      </div>
    </section>
  );
}

function Balloon({ slot, label, envelope, stripe, pilot }: { slot: string; label: string; envelope: string; stripe: string; pilot?: ReactNode }) {
  return (
    <figure className={`lp-balloon lp-balloon-${slot}`}>
      <svg viewBox={pilot ? "0 0 200 290" : "0 0 200 262"} aria-hidden="true">
        <path d="M100 6C158 6 194 50 194 98 194 148 144 186 128 206H72C56 186 6 148 6 98 6 50 42 6 100 6Z" fill={envelope} />
        <path d="M100 6C128 6 144 50 144 98 144 148 120 186 112 206H88C80 186 56 148 56 98 56 50 72 6 100 6Z" fill={stripe} />
        {pilot ? (
          <path d="M76 206 82 244M124 206 118 244" stroke="#5b3a1e" strokeWidth={3} />
        ) : (
          <>
            <path d="M76 206 82 232M124 206 118 232" stroke="#5b3a1e" strokeWidth={3} />
            <rect x={78} y={230} width={44} height={30} rx={6} fill="#a8652f" />
          </>
        )}
      </svg>
      {pilot ? (
        <>
          <div className="lp-balloon-pilot">{pilot}</div>
          <svg className="lp-balloon-basket" viewBox="0 0 200 60" aria-hidden="true">
            <path d="M60 4H140L132 52C131 57 127 60 122 60H78C73 60 69 57 68 52Z" fill="#a8652f" />
            <path d="M56 4H144" stroke="#7d4719" strokeWidth={9} strokeLinecap="round" />
            <path d="M66 22H134M68 38H132" stroke="#8d5224" strokeWidth={3} />
          </svg>
        </>
      ) : null}
      <figcaption>{label}</figcaption>
    </figure>
  );
}

function Crew() {
  return (
    <section className="lp-scene lp-crew">
      <div className="lp-scene-text">
        <h2 className="lp-h2">Bring a whole crew.</h2>
        <p>Make one thread the Pilot. It starts other threads, reads what they did, and tells you only what needs you.</p>
      </div>
      <div className="lp-air">
        <Balloon slot="captain" label="Release captain" envelope="#8257fb" stripe="#ffe04a" pilot={<Mascot accessory="goggles" />} />
        <Balloon slot="notes" label="Cut the 4.2 release notes" envelope="#ff5f9e" stripe="#ffd3e4" />
        <Balloon slot="build" label="Bump the build number" envelope="#1f9bff" stripe="#fff" />
        <Balloon slot="checkout" label="Fix flaky checkout test" envelope="#12b981" stripe="#ffe04a" />
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="lp-footer">
      <div className="lp-footer-mascot">
        <Mascot paws={false} />
      </div>
      <svg className="lp-footer-ridge" viewBox="0 0 1440 110" preserveAspectRatio="none" aria-hidden="true">
        <path fill="currentColor" d="M0 78C220 20 420 96 700 84 960 72 1110 6 1290 14 1360 18 1410 34 1440 44V110H0Z" />
      </svg>
      <div className="lp-footer-ground">
        <h2 className="lp-h2">What should it do first?</h2>
        <a href={signInHref} className="lp-btn">
          Start with a repo
        </a>
        <div className="lp-footer-row">
          <p>Runs on your own Anthropic or OpenAI key. MIT licensed.</p>
          <nav aria-label="Footer">
            <a href={sourceHref}>GitHub</a>
            <a href={signInHref}>Sign in</a>
          </nav>
        </div>
      </div>
    </footer>
  );
}

function SkyImage({ name, fetchPriority }: { name: string; fetchPriority?: "high" }) {
  return (
    <picture>
      <source type="image/avif" media="(max-width: 700px) and (max-aspect-ratio: 3/4)" srcSet={`/images/landing/${name}-portrait.avif`} />
      <source type="image/avif" srcSet={`/images/landing/${name}.avif`} />
      <img src={`/images/landing/${name}.webp`} alt="" fetchPriority={fetchPriority} />
    </picture>
  );
}

function useDusk(duskRef: RefObject<HTMLElement | null>, sunsetRef: RefObject<HTMLElement | null>) {
  const [duskNear, setDuskNear] = useState(false);

  useEffect(() => {
    const sunset = sunsetRef.current;
    if (!sunset) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setDuskNear(true);
        observer.disconnect();
      },
      { rootMargin: "150% 0px" },
    );
    observer.observe(sunset);
    return () => observer.disconnect();
  }, [sunsetRef]);

  useEffect(() => {
    const updateDusk = () => {
      if (!duskRef.current || !sunsetRef.current) return;
      const top = sunsetRef.current.getBoundingClientRect().top;
      const progress = (window.innerHeight * 0.8 - top) / (window.innerHeight * 0.6);
      duskRef.current.style.opacity = String(Math.min(1, Math.max(0, progress)));
    };
    updateDusk();
    window.addEventListener("scroll", updateDusk, { passive: true });
    window.addEventListener("resize", updateDusk);
    return () => {
      window.removeEventListener("scroll", updateDusk);
      window.removeEventListener("resize", updateDusk);
    };
  }, [duskRef, sunsetRef]);

  return duskNear;
}

export function LandingPage() {
  const rootRef = useRef<HTMLDivElement>(null);
  const duskRef = useRef<HTMLDivElement>(null);
  const sunsetRef = useRef<HTMLElement>(null);
  useMascotEyes(rootRef);
  const duskNear = useDusk(duskRef, sunsetRef);

  return (
    <div ref={rootRef} id="top" className="lp">
      <div className="lp-sky" aria-hidden="true">
        <SkyImage name="sky-day" fetchPriority="high" />
        <div ref={duskRef} className="lp-sky-dusk">
          {duskNear ? <SkyImage name="sky-dusk" /> : null}
        </div>
      </div>
      <div className="lp-content">
        <Header />
        <main>
          <Hero />
          <Walk />
          <Lunch />
          <Sunset ref={sunsetRef} />
          <Crew />
        </main>
        <Footer />
      </div>
    </div>
  );
}
