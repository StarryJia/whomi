import { createRoot } from 'react-dom/client'
import { WhomiProvider } from '../../../packages/whomi-ui'
import '../../../packages/whomi-ui/theme.css'
import Gallery from './Gallery'

createRoot(document.getElementById('root')!).render(<WhomiProvider><Gallery /></WhomiProvider>)
