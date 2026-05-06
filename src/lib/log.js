export const makeLog = (tag) => (...a) => console.log(`[${tag}]`, ...a);
