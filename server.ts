import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import cors from "cors";
import multer from "multer";
import csv from "csv-parser";
import fs from "fs";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { STEAPRStrategy, OHLCV } from "./src/server/strategyEngine";

// Initialize Firebase Admin (using default credentials or project ID)
// In a real production environment, you'd provide service account credentials
try {
  const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    initializeApp({ projectId: config.projectId });
  } else {
    initializeApp();
  }
} catch (error) {
  console.error("Firebase Admin init error:", error);
}

const upload = multer({ dest: "uploads/" });
const strategyEngine = new STEAPRStrategy();
let isStrategyActive = true;

// Auth Middleware
const authenticateUser = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing or invalid token format' });
  }

  const idToken = authHeader.split('Bearer ')[1];
  if (!idToken || idToken === 'undefined' || idToken === 'null') {
    return res.status(401).json({ error: 'Unauthorized: Token is empty or undefined. Please log in again.' });
  }

  try {
    const decodedToken = await getAuth().verifyIdToken(idToken);
    (req as any).user = decodedToken;
    next();
  } catch (error: any) {
    console.error('Error verifying auth token:', error);
    res.status(401).json({ error: 'Unauthorized: Invalid token', details: error.message });
  }
};

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json());

  // API routes FIRST
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Toggle Strategy
  app.post("/api/strategy/toggle", authenticateUser, (req, res) => {
    const { active } = req.body;
    if (typeof active === 'boolean') {
      isStrategyActive = active;
      res.json({ success: true, isStrategyActive });
    } else {
      res.status(400).json({ error: "Invalid payload" });
    }
  });

  app.get("/api/strategy/status", authenticateUser, (req, res) => {
    res.json({ isStrategyActive });
  });

  // Webhook for Broker APIs (Zerodha, Angel, Dhan)
  app.post("/api/webhook/market-data", (req, res) => {
    if (!isStrategyActive) {
      return res.json({ status: "ignored", reason: "Strategy is currently disabled" });
    }

    const data: OHLCV[] = req.body.data; // Expecting an array of OHLCV
    if (!data || !Array.isArray(data) || data.length === 0) {
      return res.status(400).json({ error: "Invalid market data format" });
    }

    try {
      const signal = strategyEngine.processData(data);
      if (signal) {
        // In a real app, we would save this to Firestore and notify users
        console.log("Generated Signal:", signal);
        res.json({ success: true, signal });
      } else {
        res.json({ success: true, message: "No signal generated" });
      }
    } catch (error: any) {
      console.error("Strategy execution error:", error);
      res.status(500).json({ error: "Strategy execution failed", details: error.message });
    }
  });

  // Upload CSV and process signals (Protected)
  app.post("/api/upload-csv", authenticateUser, upload.single("file"), (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const results: any[] = [];
    fs.createReadStream(req.file.path)
      .pipe(csv())
      .on("data", (data) => results.push(data))
      .on("end", () => {
        // Remove file after processing
        fs.unlinkSync(req.file!.path);
        
        // Map CSV to OHLCV format
        const ohlcvData: OHLCV[] = results.map(row => ({
          time: row.Date || row.time || row.timestamp || new Date().toISOString(),
          open: parseFloat(row.Open || row.open || "0"),
          high: parseFloat(row.High || row.high || "0"),
          low: parseFloat(row.Low || row.low || "0"),
          close: parseFloat(row.Close || row.close || "0"),
          volume: parseFloat(row.Volume || row.volume || "0")
        })).filter(d => !isNaN(d.close) && d.close > 0);

        if (ohlcvData.length === 0) {
          return res.status(400).json({ error: "Invalid CSV format. Need Open, High, Low, Close columns." });
        }

        // Process through strategy engine
        const signals = [];
        // Simulate streaming data to the engine
        for (let i = Math.max(0, ohlcvData.length - 50); i < ohlcvData.length; i++) {
          const slice = ohlcvData.slice(0, i + 1);
          const signal = strategyEngine.processData(slice);
          if (signal) {
            signals.push({
              id: `sig-${Date.now()}-${i}`,
              symbol: results[i].Symbol || results[i].symbol || results[i].Ticker || "UNKNOWN",
              ...signal
            });
          }
        }

        res.json({ success: true, signals: signals.reverse() }); // Newest first
      });
  });

  // Yahoo Finance Proxy for Historical Data
  app.get("/api/history", authenticateUser, async (req, res) => {
    const { symbol, range = "1y", interval = "1d" } = req.query;
    if (!symbol) {
      return res.status(400).json({ error: "Symbol is required" });
    }

    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=${range}&interval=${interval}`;
      const response = await fetch(url);
      
      if (!response.ok) {
        throw new Error(`Yahoo Finance API error: ${response.statusText}`);
      }
      
      const data = await response.json();
      const result = data.chart?.result?.[0];
      
      if (!result || !result.timestamp) {
        return res.json({ success: true, data: [] });
      }

      const timestamps = result.timestamp;
      const quote = result.indicators.quote[0];
      
      const formattedData = timestamps.map((t: number, index: number) => ({
        time: t, // lightweight-charts expects unix timestamp in seconds for daily/intraday
        open: quote.open[index],
        high: quote.high[index],
        low: quote.low[index],
        close: quote.close[index],
        volume: quote.volume[index]
      })).filter((d: any) => d.open !== null && d.close !== null);

      res.json({ success: true, data: formattedData });
    } catch (error: any) {
      console.error("Error fetching historical data:", error);
      res.status(500).json({ error: "Failed to fetch market data", details: error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
