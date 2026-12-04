import '@testing-library/jest-dom/vitest';

// jsdom doesn't implement scrolling; motion calls it while measuring animations and logs an error.
if (typeof window !== 'undefined') window.scrollTo = () => undefined;
