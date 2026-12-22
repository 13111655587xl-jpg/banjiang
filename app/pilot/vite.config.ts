import react from '@vitejs/plugin-react'
import {defineConfig} from 'vite'
export default defineConfig({
  publicDir:'../public', plugins:[react()], base:'./',
  optimizeDeps:{include:['react','react-dom/client','react/jsx-runtime']},
  server:{host:'127.0.0.1',strictPort:true}
})
