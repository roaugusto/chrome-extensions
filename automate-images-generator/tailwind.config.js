/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./sidepanel.html",
    "./sidepanel.js"
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Avenir Next", "Segoe UI", "sans-serif"]
      },
      keyframes: {
        reveal: {
          from: {
            opacity: "0",
            transform: "translateY(6px)"
          },
          to: {
            opacity: "1",
            transform: "translateY(0)"
          }
        }
      },
      animation: {
        reveal: "reveal 220ms ease-out"
      }
    }
  },
  plugins: []
};
