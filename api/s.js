import { serverFromEnv } from '../server/vercel.js';

export default {
  async fetch(request) {
    return (await serverFromEnv())(request);
  },
};
