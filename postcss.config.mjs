import path from "path";
import { fileURLToPath } from "url";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

const config = {
  plugins: {
    "@tailwindcss/postcss": {
      // Pin scanning to this app. Tailwind otherwise uses process.cwd(),
      // which crashes production builds started from a parent directory.
      base: projectRoot,
    },
  },
};

export default config;
