// Frozen copy of the server from before the catalog moved into the index. Tests use it. Never edit it.
// Books grouped by subject. Each MCP tool searches one shelf, so product and system design
// books never compete for the same top results. The Grokking course has a shelf of its own, so
// its short, keyword-dense lesson chunks never enter the other shelves' results.
export const SHELVES = {
  product: ["shape-up", "inspired", "escaping-the-build-trap", "continuous-discovery-habits", "lean-analytics"],
  // PostHog's docs and essays (2026-11-15) get a shelf of their own, like Grokking in step 8: on the product
  // shelf their short chunks and question-like titles took nearly every top 5 from the books.
  posthog: ["posthog-docs", "posthog-product-engineers"],
  "system-design": [
    "system-design-interview",
    "designing-data-intensive-applications",
    "software-architecture-the-hard-parts",
    "fundamentals-of-software-architecture",
    "building-evolutionary-architectures",
  ],
  grokking: ["grokking-system-design-interview"],
  // Node.js and frontend books share one shelf: the owner treats JavaScript and TypeScript work as one group.
  typescript: [
    "nodejs-design-patterns",
    "the-conscious-node",
    "frontend-architecture-for-design-systems",
    "advanced-react",
    "web-performance-fundamentals",
    "building-large-scale-web-apps",
    "building-micro-frontends",
    "frontend-system-design-essentials",
    "frontend-system-design-essentials-videos",
    // Official free web pages (fetched 2026-11-14) and the public slides of one Frontend Masters course.
    "web-dev",
    "mdn-web-docs",
    "chrome-for-developers",
    "react-dev",
    "owasp-cheat-sheets",
    "fem-frontend-system-design",
  ],
  // The AI Evals course (2026-11-15) is four sources, so a passage says whether it comes from the written
  // reader, a spoken lecture, a slide, or a guest talk, office hours or tool workshop.
  ai: [
    "the-ai-playbook",
    "ai-engineering",
    "ai-evals-course-reader",
    "ai-evals-course-lectures",
    "ai-evals-course-slides",
    "ai-evals-course-sessions",
  ],
  "inventory-pricing": ["inventory-optimization", "pricing-and-revenue-optimization"],
} as const;

export type Shelf = keyof typeof SHELVES;
type Slug = (typeof SHELVES)[Shelf][number];

// Human names for the MCP server instructions, so a client knows which books exist before it calls
// a tool. The Record type makes typecheck fail when a shelf gains a slug without a title here.
export const BOOKS: Record<Slug, string> = {
  "shape-up": "Shape Up, Ryan Singer",
  inspired: "Inspired, Marty Cagan",
  "escaping-the-build-trap": "Escaping the Build Trap, Melissa Perri",
  "continuous-discovery-habits": "Continuous Discovery Habits, Teresa Torres",
  "lean-analytics": "Lean Analytics, Alistair Croll and Benjamin Yoskovitz (audiobook transcript)",
  "posthog-docs":
    "PostHog docs: product analytics (events, identify, trends, funnels, retention, paths, lifecycle, stickiness, cohorts, dashboards), experiments (metrics, sample size, Bayesian and frequentist statistics, CUPED, holdouts) and feature flags (rollouts, testing) (54 pages, fetched 2026-11-15 from github.com/PostHog/posthog.com)",
  "posthog-product-engineers":
    "PostHog's product engineering articles: 35 Product Engineers essays (metrics, A/B testing, personas, user interviews, activation, retention, growth), 6 pages on what a product engineer is, and 36 Product for Engineers newsletter posts (77 pages, fetched 2026-11-15 from github.com/PostHog/posthog.com)",
  "system-design-interview": "System Design Interview, Alex Xu",
  "designing-data-intensive-applications": "Designing Data-Intensive Applications, Martin Kleppmann",
  "software-architecture-the-hard-parts": "Software Architecture: The Hard Parts, Neal Ford, Mark Richards, Pramod Sadalage, Zhamak Dehghani",
  "fundamentals-of-software-architecture": "Fundamentals of Software Architecture, Mark Richards and Neal Ford",
  "building-evolutionary-architectures": "Building Evolutionary Architectures, Neal Ford, Rebecca Parsons, Patrick Kua",
  "grokking-system-design-interview": "Grokking the System Design Interview, DesignGurus course (65 lessons)",
  "nodejs-design-patterns": "Node.js Design Patterns, 3rd edition, Mario Casciaro and Luciano Mammino (2020)",
  "the-conscious-node": "The Conscious Node (2026), production Node.js practices",
  "frontend-architecture-for-design-systems":
    "Frontend Architecture for Design Systems, Micah Godbolt (a third-party chapter summary with quizzes, not the full book)",
  "the-ai-playbook": "The AI Playbook: Mastering the Rare Art of Machine Learning Deployment, Eric Siegel (2024)",
  "ai-engineering": "AI Engineering: Building Applications with Foundation Models, Chip Huyen (2025)",
  "ai-evals-course-reader":
    "AI Evals For Engineers & PMs, Hamel Husain and Shreya Shankar, Maven course (July-August 2025): the course reader, Application-Centric AI Evals for Engineers and Technical PMs (163 pages, 11 chapters), copyrighted, local use only",
  "ai-evals-course-lectures":
    "AI Evals For Engineers & PMs, Hamel Husain and Shreya Shankar, Maven course (July-August 2025): the 8 lectures as Whisper transcripts (lesson 3 partial), copyrighted, local use only",
  "ai-evals-course-slides":
    "AI Evals For Engineers & PMs, Hamel Husain and Shreya Shankar, Maven course (July-August 2025): slides with speaker notes of 7 lectures (the lesson 7 deck is missing), copyrighted, local use only",
  "ai-evals-course-sessions":
    "AI Evals For Engineers & PMs, Hamel Husain and Shreya Shankar, Maven course (July-August 2025): 12 guest talks, 7 office hours and 10 tool workshop recordings (Braintrust, Phoenix, LangSmith) as Whisper transcripts, copyrighted, local use only",
  "inventory-optimization": "Inventory Optimization: Models and Simulations, Nicolas Vandeput (2020)",
  "pricing-and-revenue-optimization": "Pricing and Revenue Optimization, 2nd edition, Robert L. Phillips (2021)",
  "advanced-react": "Advanced React: Deep Dives, Investigations, Performance Patterns and Techniques, Nadia Makarevich (2023)",
  "web-performance-fundamentals":
    "Web Performance Fundamentals: A Frontend Developer's Guide to Profile and Optimize React Web Apps, Nadia Makarevich (2025)",
  "building-large-scale-web-apps": "Building Large Scale Web Apps: A React Field Guide, Addy Osmani and Hassan Djirdeh (2024)",
  "building-micro-frontends":
    "Building Micro-Frontends: Distributed Systems for the Frontend, 2nd edition, Luca Mezzalira (2025)",
  "frontend-system-design-essentials": "Frontend System Design Essentials, Juntao Qiu, the course book (22 chapters and 2 case studies)",
  "frontend-system-design-essentials-videos":
    "Frontend System Design Essentials, Juntao Qiu, the course videos (transcripts of 47 lessons)",
  "web-dev": "web.dev, Google: Core Web Vitals, rendering performance, long tasks, web workers, fonts and images (14 official web pages, CC BY 4.0, fetched 2026-11-14)",
  "mdn-web-docs":
    "MDN Web Docs, Mozilla: Web Workers, the JavaScript execution model and event loop, IndexedDB, storage quotas, the critical rendering path, Intersection Observer, scroll anchoring (8 web pages, CC BY-SA 2.5, fetched 2026-11-14)",
  "chrome-for-developers":
    "Chrome for Developers, Google: the DevTools Performance panel reference, Long Animation Frames, memory problems, how a browser renders a page, prerendering (5 web pages, CC BY 4.0, fetched 2026-11-14)",
  "react-dev":
    "react.dev, the official React docs: React Compiler, useTransition, useDeferredValue, React Performance Tracks and the React 19.3 release post (5 web pages, CC BY 4.0, fetched 2026-11-14)",
  "owasp-cheat-sheets":
    "OWASP Cheat Sheet Series: Cross Site Scripting Prevention, Cross-Site Request Forgery Prevention, Content Security Policy (3 web pages, CC BY-SA 4.0, fetched 2026-11-14)",
  "fem-frontend-system-design":
    "Frontend System Design Fundamentals, Evgenii Ray, Frontend Masters course slides (2024), slides and not a book, 8 sections, copyrighted, local use only",
};

export function shelfOf(book: string): Shelf | undefined {
  return (Object.keys(SHELVES) as Shelf[]).find((shelf) => (SHELVES[shelf] as readonly string[]).includes(book));
}
