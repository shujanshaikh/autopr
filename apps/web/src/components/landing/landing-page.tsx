import { Link } from "@tanstack/react-router";
import { ArrowUp, GitPullRequest } from "lucide-react";
import { AutoprIcon, AutoprWordmark } from "#/components/icons/autopr-logo";

const signInHref = "/api/auth/sign-in?returnTo=%2Fdashboard";
const sourceHref = "https://github.com/shujanshaikh/autoprdev";

const reasons = [
  {
    title: "Your own key",
    copy: "Add an Anthropic or OpenAI API key and each thread's agent runs Claude or GPT models on it, with no markup on tokens.",
  },
  {
    title: "A computer for every thread",
    copy: "A thread can get its own VM on its own branch, booted from a snapshot taken after your setup script ran. The agent can run your app and click through it, not just the tests.",
  },
  {
    title: "Steer it from your phone",
    copy: "The mobile app reads the same live threads, so you can check on a run or send the next message from anywhere.",
  },
  {
    title: "Open source",
    copy: "MIT licensed. Read the code, fork it, change it.",
  },
] as const;

function Wordmark() {
  return (
    <a href="#top" className="lp-wordmark" aria-label="AutoPR home">
      <AutoprIcon className="lp-wordmark-icon" />
      <AutoprWordmark className="lp-wordmark-text" />
    </a>
  );
}

function Header() {
  return (
    <header className="lp-header">
      <Wordmark />
      <nav className="lp-nav" aria-label="Primary">
        <a href="#how">How it works</a>
        <a href="#why">Why AutoPR</a>
        <a href={sourceHref}>GitHub</a>
      </nav>
      <div className="lp-header-actions">
        <a href={signInHref} className="lp-signin">
          Sign in
        </a>
        <a href={signInHref} className="lp-btn lp-btn-ink lp-btn-sm">
          Get started
        </a>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className="lp-hero">
      <div className="lp-hero-copy">
        <h1 className="lp-h1">Describe the change. Get the pull request.</h1>
        <p className="lp-lede">
          AutoPR gives every thread its own cloud computer. The agent edits and tests your code there, then opens a pull request on GitHub.
        </p>
        <div className="lp-ctas">
          <a href={signInHref} className="lp-btn lp-btn-coral">
            Start with a repo
          </a>
          <a href={sourceHref} className="lp-btn lp-btn-line">
            Read the source
          </a>
        </div>
        <ul className="lp-facts">
          <li>Claude or GPT models, on your API key</li>
          <li>MIT licensed</li>
          <li>Web and mobile</li>
        </ul>
      </div>
      <div className="lp-hero-art">
        <img className="lp-peek" src="/images/landing/hero-peek.png" alt="" width={247} height={211} />
        <div className="lp-shot">
          <img
            src="/images/landing/app-thread.webp"
            alt="An AutoPR thread: the agent adds rate limiting to an upload endpoint, runs the tests, and shows the diff next to the conversation."
            width={2880}
            height={1800}
          />
        </div>
      </div>
    </section>
  );
}

function PromptPanel() {
  return (
    <div className="lp-panel">
      <p className="lp-panel-ask">Someone hammered POST /api/upload with 40k requests last night. Rate-limit it per user (20/min), return 429 with Retry-After, and add a test.</p>
      <div className="lp-panel-bar">
        <span>acme/web</span>
        <span>Boat</span>
        <span className="lp-panel-send" aria-hidden="true">
          <ArrowUp className="size-3.5" />
        </span>
      </div>
    </div>
  );
}

function WorkPanel() {
  return (
    <div className="lp-panel">
      <ul className="lp-log">
        <li>
          Read <code>upload.ts</code> and <code>lib/rate-limit.ts</code>
        </li>
        <li>
          Edited <code>apps/api/upload.ts</code> <ins>+8</ins> <del>−1</del>
        </li>
        <li>
          Edited <code>apps/api/upload.test.ts</code> <ins>+9</ins>
        </li>
        <li>
          Ran the tests <ins>all passed</ins>
        </li>
      </ul>
    </div>
  );
}

function PullRequestPanel() {
  return (
    <div className="lp-panel">
      <div className="lp-pr">
        <GitPullRequest aria-hidden="true" className="size-5 text-[#3fb950]" />
        <div>
          <p className="lp-pr-title">Add rate limiting to the upload endpoint</p>
          <p className="lp-pr-meta">
            #214 · autopr/upload-rate-limit into main · <ins>+17</ins> <del>−1</del>
          </p>
        </div>
      </div>
    </div>
  );
}

const steps = [
  {
    time: "2:14 pm",
    title: "Describe the change",
    copy: "Write it the way you would in an issue. Pick the repository and branch, and send.",
    panel: <PromptPanel />,
  },
  {
    time: "2:15 pm",
    title: "The agent works in its own sandbox",
    copy: "It reads the code, edits files, and runs your tests on a cloud computer. Watch it live or close the tab.",
    panel: <WorkPanel />,
  },
  {
    time: "2:21 pm",
    title: "Review the pull request",
    copy: "Read the diff in the thread, ask for changes if you need them, then commit, push, and open the pull request.",
    panel: <PullRequestPanel />,
  },
] as const;

function HowItWorks() {
  return (
    <section id="how" className="lp-section">
      <h2 className="lp-h2">How a thread becomes a pull request</h2>
      <ol className="lp-steps">
        {steps.map((step) => (
          <li key={step.title} className="lp-step">
            <div className="lp-step-text">
              <p className="lp-step-time">{step.time}</p>
              <h3>{step.title}</h3>
              <p>{step.copy}</p>
            </div>
            {step.panel}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Reasons() {
  return (
    <section id="why" className="lp-section lp-why">
      <h2 className="lp-h2">Why AutoPR</h2>
      <dl className="lp-reasons">
        {reasons.map((reason) => (
          <div key={reason.title} className="lp-reason">
            <dt>{reason.title}</dt>
            <dd>{reason.copy}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Closing() {
  return (
    <section className="lp-closing">
      <h2 className="lp-h2">Your next pull request starts with one sentence.</h2>
      <a href={signInHref} className="lp-composer">
        <span className="lp-composer-text">Add rate limiting to the upload endpoint</span>
        <span className="lp-composer-send">
          Start
          <ArrowUp aria-hidden="true" className="size-4" />
        </span>
      </a>
    </section>
  );
}

function Footer() {
  return (
    <footer className="lp-footer">
      <Wordmark />
      <nav className="lp-footer-links" aria-label="Footer">
        <Link to="/dashboard">Open app</Link>
        <a href={sourceHref}>GitHub</a>
        <a href={signInHref}>Sign in</a>
      </nav>
      <p>© 2026 AutoPR. MIT licensed.</p>
    </footer>
  );
}

export function LandingPage() {
  return (
    <div id="top" className="lp">
      <Header />
      <main>
        <Hero />
        <HowItWorks />
        <Reasons />
        <Closing />
      </main>
      <Footer />
    </div>
  );
}
