//+------------------------------------------------------------------+
//|                                           TradeSync_Receiver.mq5 |
//|                        TradeSync MT5 Automated Copy Engine        |
//|                                  https://tradesync.io            |
//+------------------------------------------------------------------+
#property copyright "TradeSync MT5"
#property link      "https://tradesync.io"
#property version   "1.00"
#property description "Child/Trader Terminal Receiver for TradeSync MT5."
#property description "Polls authorized copy instructions, executes orders via MT5 trade API, and reports execution ACKs."
#property strict

#include <Trade\Trade.mqh>

//--- Input Parameters
input group "=== TradeSync Bridge Configuration ==="
input string   InpServerUrl         = "https://your-tradesync-app.vercel.app"; // TradeSync Bridge Base URL (no trailing slash)
input string   InpTerminalToken     = "PASTE_CHILD_TERMINAL_TOKEN_HERE";       // Child Terminal Secret Token (from TradeSync Dashboard)
input int      InpPollingIntervalMs = 500;                                     // Polling interval in milliseconds
input int      InpRequestTimeoutMs  = 3000;                                    // WebRequest timeout (ms)

input group "=== Order Execution & Safety ==="
input ulong    InpMagicNumber       = 888999;                          // Magic number for copied child trades
input ulong    InpMaxSlippagePoints = 30;                              // Max allowed slippage in points
input string   InpComment           = "TradeSync Copy";                // Order comment
input bool     InpVerboseLogs       = true;                            // Output detailed execution logs

//--- Reliability & Duplicate Protection Constants
#define MAX_PROCESSED_CACHE             256
#define MAX_PENDING_ACKS                64
#define MAX_ACK_RETRIES                 30
#define ACK_RETRY_DELAY_SEC             2
#define RECEIVER_HEARTBEAT_INTERVAL_SEC 30
#define MAX_SYMBOL_SPECS                24
#define MAX_LOCAL_MAPPINGS              512
#define MAX_PROCESSED_DEALS             1024
#define MAX_PENDING_TRADE_DEALS         64
#define MAX_SUPPRESSED_PARENT_CLOSES    32
#define PARENT_CLOSE_SUPPRESS_SEC       20

struct ProcessedInstructionRecord
{
   string   instructionId;
   string   status;
   ulong    childTicket;
   double   fillPrice;
   int      errCode;
   string   errMsg;
   uint     latencyMs;
   double   executedLots;
   double   closePrice;
   bool     hasRealizedProfit;
   double   realizedProfit;
   double   commission;
   double   swap;
   datetime recordedAt;
};

struct PendingAckRecord
{
   string   instructionId;
   string   status;
   ulong    childTicket;
   double   fillPrice;
   int      errCode;
   string   errMsg;
   uint     latencyMs;
   double   executedLots;
   double   closePrice;
   bool     hasRealizedProfit;
   double   realizedProfit;
   double   commission;
   double   swap;
   int      attempts;
   datetime nextRetryAt;
};

struct ParentChildMappingRecord
{
   ulong    parentTicket;
   ulong    childTicket;
   long     positionId;
   string   symbol;
   double   remainingLots;
   bool     isOpen;
   datetime updatedAt;
};

struct PendingTradeDealRecord
{
   string   dealKey;
   string   payload;
   string   eventTag;
   int      attempts;
   datetime nextRetryAt;
};

struct SuppressedParentCloseRecord
{
   ulong    positionId;
   double   volume;
   datetime expiresAt;
};

//--- Global Variables
CTrade   g_Trade;
bool     g_IsPollInFlight = false;
datetime g_LastPollSuccessLog = 0;
datetime g_LastPollErrorLog = 0;
int      g_LastPollErrorCode = 0;
datetime g_LastHeartbeat = 0;

ProcessedInstructionRecord  g_ProcessedCache[];
int                         g_ProcessedWriteIdx = 0;
PendingAckRecord            g_PendingAcks[];
ParentChildMappingRecord    g_LocalMappings[];
ulong                       g_ProcessedDeals[];
int                         g_ProcessedDealsCount = 0;
PendingTradeDealRecord      g_PendingTradeDeals[];
SuppressedParentCloseRecord g_SuppressedParentCloses[];

//+------------------------------------------------------------------+
//| Expert initialization function                                   |
//+------------------------------------------------------------------+
int OnInit()
{
   PrintFormat("[TradeSync Receiver] Initializing on child account %I64u (%s) on server '%s'...",
               AccountInfoInteger(ACCOUNT_LOGIN),
               AccountInfoString(ACCOUNT_COMPANY),
               AccountInfoString(ACCOUNT_SERVER));

   if(!EnsureDemoAccount("OnInit"))
   {
      return(INIT_FAILED);
   }

   // 1. Strict Server URL Validation
   string cleanUrl = InpServerUrl;
   StringTrimLeft(cleanUrl);
   StringTrimRight(cleanUrl);
   if(StringLen(cleanUrl) == 0 || cleanUrl == "https://your-tradesync-app.vercel.app" || cleanUrl == "http://localhost:3000")
   {
      Print("==========================================================================");
      Print("[TradeSync Receiver] CONFIGURATION ERROR: Invalid InpServerUrl!");
      Print("[TradeSync Receiver] Please set InpServerUrl to your deployed TradeSync domain (e.g. https://your-app.vercel.app).");
      Print("[TradeSync Receiver] Also verify Tools -> Options -> Expert Advisors -> 'Allow WebRequest for listed URL' includes this URL.");
      Print("==========================================================================");
      if(cleanUrl == "https://your-tradesync-app.vercel.app" || StringLen(cleanUrl) == 0)
      {
         return(INIT_PARAMETERS_INCORRECT);
      }
   }

   // 2. Strict Terminal Secret Token Validation
   string cleanToken = InpTerminalToken;
   StringTrimLeft(cleanToken);
   StringTrimRight(cleanToken);
   if(StringLen(cleanToken) == 0 ||
      cleanToken == "PASTE_CHILD_TERMINAL_TOKEN_HERE" ||
      cleanToken == "ts_child_demo_token_223344")
   {
      Print("==========================================================================");
      Print("[TradeSync Receiver] CONFIGURATION ERROR: Missing or placeholder Terminal Token!");
      Print("[TradeSync Receiver] 1. Open your TradeSync MT5 Admin Dashboard.");
      Print("[TradeSync Receiver] 2. Navigate to 'MT5 Connections' or 'Child Accounts'.");
      Print("[TradeSync Receiver] 3. Register your Child account (Broker: XM, Server: xmglobal_mt5 2, Login: " + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + ").");
      Print("[TradeSync Receiver] 4. Copy the generated secret token (starts with ts_child_...).");
      Print("[TradeSync Receiver] 5. Paste it into the InpTerminalToken input parameter of this EA.");
      Print("==========================================================================");
      return(INIT_PARAMETERS_INCORRECT);
   }

   // 3. Validate Algo Trading button state
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED))
   {
      Print("[TradeSync Receiver] CRITICAL: Algo Trading is disabled in MT5 terminal. Orders will fail until Algo Trading is enabled!");
   }

   // Initialize CTrade helper
   g_Trade.SetExpertMagicNumber(InpMagicNumber);
   g_Trade.SetDeviationInPoints(InpMaxSlippagePoints);
   g_Trade.SetTypeFilling(ORDER_FILLING_FOK);

   ArrayResize(g_ProcessedDeals, MAX_PROCESSED_DEALS);
   g_ProcessedDealsCount = 0;
   ArrayResize(g_PendingTradeDeals, 0);
   ArrayResize(g_SuppressedParentCloses, 0);

   // Load persisted processed-instruction cache and internal parent-child mappings before polling
   LoadProcessedCacheFromDisk();
   LoadMappingsFromDisk();

   // Configure millisecond polling timer
   if(!EventSetMillisecondTimer(InpPollingIntervalMs))
   {
      PrintFormat("[TradeSync Receiver] Failed to start millisecond timer (%d ms)", InpPollingIntervalMs);
      return(INIT_FAILED);
   }

   SendReceiverHeartbeat();

   PrintFormat("[TradeSync Receiver] Running. Polling interval: %d ms. Server: %s", InpPollingIntervalMs, InpServerUrl);
   Print("[TradeSync Receiver] Ensure '" + InpServerUrl + "' is listed in Tools -> Options -> Expert Advisors -> Allow WebRequest");
   return(INIT_SUCCEEDED);
}

//+------------------------------------------------------------------+
//| Expert deinitialization function                                 |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   EventKillTimer();
   PersistMappingsToDisk();
   PrintFormat("[TradeSync Receiver] Deinitialized (reason: %d)", reason);
}

//+------------------------------------------------------------------+
//| Timer function: Polls pending instructions from TradeSync Bridge |
//+------------------------------------------------------------------+
void OnTimer()
{
   if(g_IsPollInFlight) return; // Prevent re-entrant network congestion

   g_IsPollInFlight = true;
   FlushPendingAcks();
   FlushPendingTradeDeals();
   PollAndExecuteInstructions();

   datetime now = TimeLocal();
   if(g_LastHeartbeat == 0 || (now - g_LastHeartbeat) >= RECEIVER_HEARTBEAT_INTERVAL_SEC)
   {
      SendReceiverHeartbeat();
   }

   g_IsPollInFlight = false;
}

//+------------------------------------------------------------------+
//| Trade Transaction Handler: Detect child manual closes & SL/TP    |
//| Syncs authoritative realized exits to /bridge/events/trade-deal  |
//+------------------------------------------------------------------+
void OnTradeTransaction(const MqlTradeTransaction& trans,
                        const MqlTradeRequest& request,
                        const MqlTradeResult& result)
{
   if(!EnsureDemoAccount("OnTradeTransaction")) return;

   if(trans.type != TRADE_TRANSACTION_DEAL_ADD) return;

   ulong dealTicket = trans.deal;
   if(dealTicket == 0) return;

   if(IsDealProcessed(dealTicket)) return;

   if(!HistoryDealSelect(dealTicket)) return;

   long   dealEntry  = HistoryDealGetInteger(dealTicket, DEAL_ENTRY);
   long   dealType   = HistoryDealGetInteger(dealTicket, DEAL_TYPE);
   ulong  magic      = (ulong)HistoryDealGetInteger(dealTicket, DEAL_MAGIC);
   ulong  position   = (ulong)HistoryDealGetInteger(dealTicket, DEAL_POSITION_ID);
   long   dealReason = HistoryDealGetInteger(dealTicket, DEAL_REASON);
   string symbol     = HistoryDealGetString(dealTicket, DEAL_SYMBOL);
   double volume     = HistoryDealGetDouble(dealTicket, DEAL_VOLUME);
   double price      = HistoryDealGetDouble(dealTicket, DEAL_PRICE);
   double dealProfit = HistoryDealGetDouble(dealTicket, DEAL_PROFIT);
   double dealComm   = HistoryDealGetDouble(dealTicket, DEAL_COMMISSION);
   double dealSwap   = HistoryDealGetDouble(dealTicket, DEAL_SWAP);

   // Process only exit deals (manual close, SL, TP, stop-out, etc.)
   if(dealEntry != DEAL_ENTRY_OUT && dealEntry != DEAL_ENTRY_OUT_BY) return;
   if(dealType != DEAL_TYPE_BUY && dealType != DEAL_TYPE_SELL) return;
   if(position == 0 || StringLen(symbol) == 0 || volume <= 0.0) return;

   // Verify ownership: EA exit deals carry InpMagicNumber, while manual/SL/TP exits
   // may carry DEAL_MAGIC == 0 so we verify via local mapping or entry deal magic.
   int mapIdx = FindMappingIndexByChildOrPos(position);
   bool isOwned = (magic == InpMagicNumber) ||
                  (mapIdx >= 0) ||
                  HasEaEntryDealInPositionHistory((long)position);
   if(!isOwned) return;

   // Skip deals originating from a parent-instructed CLOSE executed by this EA
   if(ConsumeParentCloseSuppression(position, volume))
   {
      MarkDealProcessed(dealTicket);
      return;
   }

   MarkDealProcessed(dealTicket);

   // Determine whether position remains open (partial exit) or is fully closed
   double remainingLots = 0.0;
   if(SelectOpenPositionByTicketOrId(position, (long)position))
   {
      double rem = PositionGetDouble(POSITION_VOLUME);
      if(rem > 0.00001)
      {
         remainingLots = rem;
      }
   }

   string closeType = (remainingLots > 0.00001) ? "PARTIAL" : "FULL";
   string closeReason = MapDealReasonToString(dealReason);

   ulong ticketToReport = position;
   if(mapIdx >= 0)
   {
      if(g_LocalMappings[mapIdx].childTicket > 0)
      {
         ticketToReport = g_LocalMappings[mapIdx].childTicket;
      }
      g_LocalMappings[mapIdx].remainingLots = remainingLots;
      g_LocalMappings[mapIdx].isOpen = (remainingLots > 0.00001);
      g_LocalMappings[mapIdx].updatedAt = TimeLocal();
      PersistMappingsToDisk();
   }

   if(InpVerboseLogs)
   {
      PrintFormat("[TradeSync Receiver] Child %s EXIT detected (%s): Deal #%I64u Pos #%I64u %s %.2f lots @ %.5f (Rem: %.2f, Profit: %.2f)",
                  closeType, closeReason, dealTicket, position, symbol, volume, price, remainingLots, dealProfit);
   }

   SendChildTradeDealEvent(ticketToReport, position, dealTicket,
                           symbol, closeType, closeReason, volume, remainingLots,
                           price, dealProfit, dealComm, dealSwap);
}

//+------------------------------------------------------------------+
//| Throttled child terminal health, balance & symbolSpecs heartbeat |
//+------------------------------------------------------------------+
void SendReceiverHeartbeat()
{
   if(!EnsureDemoAccount("SendReceiverHeartbeat")) return;

   g_LastHeartbeat = TimeLocal();
   string url = InpServerUrl + "/api/v1/bridge/heartbeat";
   string autoTradingStr = (TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) != 0) ? "true" : "false";
   string eventTimestampUtc = FormatUtcIso8601(TimeGMT());
   string symbolSpecsJson = BuildSymbolSpecsJson();

   string payload = StringFormat(
      "{\"account_number\":\"%I64u\",\"tradeMode\":\"DEMO\",\"balance\":%.2f,\"equity\":%.2f,\"margin\":%.2f,\"freeMargin\":%.2f,\"autoTradingEnabled\":%s,\"eventTimestamp\":\"%s\",\"symbolSpecs\":%s}",
      AccountInfoInteger(ACCOUNT_LOGIN),
      AccountInfoDouble(ACCOUNT_BALANCE),
      AccountInfoDouble(ACCOUNT_EQUITY),
      AccountInfoDouble(ACCOUNT_MARGIN),
      AccountInfoDouble(ACCOUNT_MARGIN_FREE),
      autoTradingStr,
      EscapeJsonString(eventTimestampUtc),
      symbolSpecsJson
   );

   char postData[];
   char resultData[];
   string resultHeaders;
   string headers = "Content-Type: application/json\r\n" +
                    "X-Terminal-Token: " + InpTerminalToken + "\r\n" +
                    "X-Account-Number: " + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + "\r\n";

   StringToCharArray(payload, postData, 0, WHOLE_ARRAY, CP_UTF8);
   ArrayResize(postData, ArraySize(postData) - 1);

   ResetLastError();
   int res = WebRequest("POST", url, headers, InpRequestTimeoutMs, postData, resultData, resultHeaders);
   if(res != 200 && res != 201 && InpVerboseLogs)
   {
      PrintFormat("[TradeSync Receiver] Heartbeat telemetry notice (HTTP %d, Err %d)", res, GetLastError());
   }
}

//+------------------------------------------------------------------+
//| Poll pending instructions & dispatch execution                   |
//+------------------------------------------------------------------+
void PollAndExecuteInstructions()
{
   if(!EnsureDemoAccount("PollAndExecuteInstructions")) return;

   string url = InpServerUrl + "/api/v1/bridge/instructions/pending";
   char postData[];
   char resultData[];
   string resultHeaders;
   string headers = "Content-Type: application/json\r\n" +
                    "X-Terminal-Token: " + InpTerminalToken + "\r\n" +
                    "X-Account-Number: " + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + "\r\n";

   ResetLastError();
   int res = WebRequest("GET", url, headers, InpRequestTimeoutMs, postData, resultData, resultHeaders);

   if(res == -1)
   {
      // Error 4014 = URL not allowed in WebRequest settings
      int err = GetLastError();
      datetime now = TimeLocal();
      if(err != g_LastPollErrorCode || (now - g_LastPollErrorLog) >= 30)
      {
         g_LastPollErrorLog = now;
         g_LastPollErrorCode = err;
         if(err == 4014)
         {
            PrintFormat("[TradeSync Receiver] WebRequest blocked (Error 4014): Add '%s' to Tools -> Options -> Expert Advisors -> Allow WebRequest", InpServerUrl);
         }
         else
         {
            PrintFormat("[TradeSync Receiver] Poll WebRequest FAILED (Error %d) on GET %s", err, url);
         }
      }
      return;
   }

   string responseText = CharArrayToString(resultData, 0, WHOLE_ARRAY, CP_UTF8);

   if(res != 200)
   {
      datetime now = TimeLocal();
      if(res != g_LastPollErrorCode || (now - g_LastPollErrorLog) >= 30)
      {
         g_LastPollErrorLog = now;
         g_LastPollErrorCode = res;
         PrintFormat("[TradeSync Receiver] Poll FAILED (HTTP %d) on GET %s | Response: %s", res, url, responseText);
      }
      return;
   }

   bool reconnectedAfterError = (g_LastPollErrorCode != 0);
   g_LastPollErrorCode = 0;
   if(reconnectedAfterError)
   {
      Print("[TradeSync Receiver] Connection restored — refreshing verified balance & symbolSpecs heartbeat.");
      SendReceiverHeartbeat();
   }

   datetime now = TimeLocal();
   if(g_LastPollSuccessLog == 0 || (now - g_LastPollSuccessLog) >= 30)
   {
      g_LastPollSuccessLog = now;
      PrintFormat("[TradeSync Receiver] Poll OK (HTTP 200) | Response: %s", responseText);
   }

   if(StringLen(responseText) < 10) return;

   // Parse JSON instruction payload
   ParseAndProcessPayload(responseText);
}

//+------------------------------------------------------------------+
//| Select valid broker filling mode based on execution and symbol   |
//| Returns true if a valid supported mode was configured.          |
//| Returns false if no supported policy is available.               |
//+------------------------------------------------------------------+
bool ApplyBrokerFillingMode(string sym)
{
   long exeMode = SymbolInfoInteger(sym, SYMBOL_TRADE_EXEMODE);
   uint fillingMode = (uint)SymbolInfoInteger(sym, SYMBOL_FILLING_MODE);

   // 1. If broker explicitly advertises filling mode bitmask
   if(fillingMode > 0)
   {
      // Check IOC flag (bit 2)
      if((fillingMode & SYMBOL_FILLING_IOC) != 0)
      {
         g_Trade.SetTypeFilling(ORDER_FILLING_IOC);
         return true;
      }
      // Check FOK flag (bit 1)
      if((fillingMode & SYMBOL_FILLING_FOK) != 0)
      {
         g_Trade.SetTypeFilling(ORDER_FILLING_FOK);
         return true;
      }
      if(exeMode == SYMBOL_TRADE_EXECUTION_EXCHANGE)
      {
         g_Trade.SetTypeFilling(ORDER_FILLING_RETURN);
         return true;
      }
   }

   // 2. Broker returns 0 for SYMBOL_FILLING_MODE (standard for MT5 Forex Market Execution)
   if(exeMode == SYMBOL_TRADE_EXECUTION_MARKET)
   {
      // In Market Execution, RETURN is forbidden by MT5 protocol; IOC is standard
      g_Trade.SetTypeFilling(ORDER_FILLING_IOC);
      return true;
   }
   else if(exeMode == SYMBOL_TRADE_EXECUTION_INSTANT || exeMode == SYMBOL_TRADE_EXECUTION_REQUEST)
   {
      g_Trade.SetTypeFilling(ORDER_FILLING_FOK);
      return true;
   }
   else if(exeMode == SYMBOL_TRADE_EXECUTION_EXCHANGE)
   {
      g_Trade.SetTypeFilling(ORDER_FILLING_RETURN);
      return true;
   }

   // No valid supported policy can be determined safely
   PrintFormat("[TradeSync Receiver] CRITICAL ERROR: Unable to determine valid filling mode for symbol '%s' (ExeMode: %d, FillingMode: %u)",
               sym, exeMode, fillingMode);
   return false;
}

//+------------------------------------------------------------------+
//| Robust JSON parser for TradeSync instruction array               |
//| Handles quotes, escapes, nested braces, and multiple items       |
//+------------------------------------------------------------------+
void ParseAndProcessPayload(string json)
{
   int instPos = StringFind(json, "\"instructions\":");
   if(instPos < 0) return;

   int arrayOpen = StringFind(json, "[", instPos);
   if(arrayOpen < 0) return;

   int jsonLen = StringLen(json);
   int i = arrayOpen + 1;

   while(i < jsonLen)
   {
      // Find start of next JSON object '{'
      while(i < jsonLen && StringGetCharacter(json, i) != '{' && StringGetCharacter(json, i) != ']')
      {
         i++;
      }

      if(i >= jsonLen || StringGetCharacter(json, i) == ']')
      {
         break; // End of instructions array
      }

      int objStart = i;
      int braceDepth = 0;
      bool inQuotes = false;
      bool escaped = false;
      int objEnd = -1;

      for(int j = objStart; j < jsonLen; j++)
      {
         ushort c = StringGetCharacter(json, j);
         if(escaped)
         {
            escaped = false;
            continue;
         }
         if(c == '\\')
         {
            escaped = true;
            continue;
         }
         if(c == '\"')
         {
            inQuotes = !inQuotes;
            continue;
         }
         if(!inQuotes)
         {
            if(c == '{')
            {
               braceDepth++;
            }
            else if(c == '}')
            {
               braceDepth--;
               if(braceDepth == 0)
               {
                  objEnd = j;
                  break;
               }
            }
         }
      }

      if(objEnd > objStart)
      {
         string objJson = StringSubstr(json, objStart, objEnd - objStart + 1);
         ExecuteSingleInstruction(objJson);
         i = objEnd + 1;
      }
      else
      {
         Print("[TradeSync Receiver] PARSE ERROR: Unbalanced JSON object inside instructions array.");
         break;
      }
   }
}

//+------------------------------------------------------------------+
//| Extract string value by JSON key                                 |
//+------------------------------------------------------------------+
string ExtractJsonString(string json, string key)
{
   string needle = "\"" + key + "\":\"";
   int p1 = StringFind(json, needle);
   if(p1 < 0) return "";
   p1 += StringLen(needle);
   int p2 = StringFind(json, "\"", p1);
   if(p2 < 0) return "";
   return StringSubstr(json, p1, p2 - p1);
}

//+------------------------------------------------------------------+
//| Extract numeric double value by JSON key                         |
//+------------------------------------------------------------------+
double ExtractJsonDouble(string json, string key)
{
   string needle = "\"" + key + "\":";
   int p1 = StringFind(json, needle);
   if(p1 < 0) return 0.0;
   p1 += StringLen(needle);
   
   // Skip any spaces or quotes
   while(p1 < StringLen(json) && (StringGetCharacter(json, p1) == ' ' || StringGetCharacter(json, p1) == '\"')) p1++;
   
   int p2 = p1;
   while(p2 < StringLen(json))
   {
      ushort c = StringGetCharacter(json, p2);
      if((c >= '0' && c <= '9') || c == '.' || c == '-') p2++;
      else break;
   }
   if(p2 == p1) return 0.0;
   return StringToDouble(StringSubstr(json, p1, p2 - p1));
}

//+------------------------------------------------------------------+
//| Extract numeric integer/ulong value by JSON key                  |
//| Parses full 64-bit digits directly via StringToInteger           |
//| Handles both integer ("key": 123) and string ("key": "123")      |
//+------------------------------------------------------------------+
ulong ExtractJsonUlong(string json, string key)
{
   string needle = "\"" + key + "\":";
   int p1 = StringFind(json, needle);
   if(p1 < 0) return 0;
   p1 += StringLen(needle);
   
   // Skip any spaces or quotes
   while(p1 < StringLen(json) && (StringGetCharacter(json, p1) == ' ' || StringGetCharacter(json, p1) == '\"')) p1++;
   
   int p2 = p1;
   while(p2 < StringLen(json))
   {
      ushort c = StringGetCharacter(json, p2);
      if(c >= '0' && c <= '9') p2++;
      else break;
   }
   if(p2 == p1) return 0;
   return (ulong)StringToInteger(StringSubstr(json, p1, p2 - p1));
}

//+------------------------------------------------------------------+
//| Extract boolean value by JSON key                                |
//| Handles "key": true, "key": false, "key": 1, "key": 0           |
//+------------------------------------------------------------------+
bool ExtractJsonBool(string json, string key, bool defaultValue = false)
{
   string needle = "\"" + key + "\":";
   int p1 = StringFind(json, needle);
   if(p1 < 0) return defaultValue;
   p1 += StringLen(needle);

   while(p1 < StringLen(json) && (StringGetCharacter(json, p1) == ' ' || StringGetCharacter(json, p1) == '\"')) p1++;

   if(StringFind(json, "true", p1) == p1) return true;
   if(StringFind(json, "false", p1) == p1) return false;
   if(StringFind(json, "1", p1) == p1) return true;
   if(StringFind(json, "0", p1) == p1) return false;

   return defaultValue;
}

//+------------------------------------------------------------------+
//| Check if key exists and is non-null in JSON                      |
//+------------------------------------------------------------------+
bool HasJsonKey(string json, string key)
{
   string needle = "\"" + key + "\":";
   int p1 = StringFind(json, needle);
   if(p1 < 0) return false;
   p1 += StringLen(needle);
   while(p1 < StringLen(json) && StringGetCharacter(json, p1) == ' ') p1++;
   if(StringFind(json, "null", p1) == p1) return false;
   return true;
}

//+------------------------------------------------------------------+
//| Build clean child-visible MT5 comment (never exposes parent ID)  |
//+------------------------------------------------------------------+
string BuildSafeChildOrderComment()
{
   string c = InpComment;
   StringTrimLeft(c);
   StringTrimRight(c);

   int tsPos = StringFind(c, "TS#");
   if(tsPos >= 0)
   {
      c = StringSubstr(c, 0, tsPos);
      StringTrimRight(c);
   }
   int mPos = StringFind(c, "M#");
   if(mPos >= 0)
   {
      c = StringSubstr(c, 0, mPos);
      StringTrimRight(c);
   }

   if(StringLen(c) == 0) c = "TradeSync Copy";
   if(StringLen(c) > 31) c = StringSubstr(c, 0, 31);
   return c;
}

//+------------------------------------------------------------------+
//| Deal deduplication helpers for OnTradeTransaction                |
//+------------------------------------------------------------------+
bool IsDealProcessed(ulong dealTicket)
{
   for(int i = 0; i < g_ProcessedDealsCount; i++)
   {
      if(g_ProcessedDeals[i] == dealTicket) return true;
   }
   return false;
}

void MarkDealProcessed(ulong dealTicket)
{
   if(dealTicket == 0 || IsDealProcessed(dealTicket)) return;
   if(g_ProcessedDealsCount >= ArraySize(g_ProcessedDeals))
   {
      int half = g_ProcessedDealsCount / 2;
      for(int i = 0; i < half; i++)
      {
         g_ProcessedDeals[i] = g_ProcessedDeals[i + half];
      }
      g_ProcessedDealsCount = half;
   }
   g_ProcessedDeals[g_ProcessedDealsCount++] = dealTicket;
}

//+------------------------------------------------------------------+
//| Suppress duplicate exit events for synchronous/async EA closes   |
//+------------------------------------------------------------------+
void RegisterParentCloseSuppression(ulong positionId, double volume)
{
   if(positionId == 0) return;
   datetime now = TimeLocal();
   int count = ArraySize(g_SuppressedParentCloses);
   for(int i = count - 1; i >= 0; i--)
   {
      if(g_SuppressedParentCloses[i].expiresAt < now)
      {
         int last = ArraySize(g_SuppressedParentCloses) - 1;
         if(i != last) g_SuppressedParentCloses[i] = g_SuppressedParentCloses[last];
         ArrayResize(g_SuppressedParentCloses, last);
      }
   }

   count = ArraySize(g_SuppressedParentCloses);
   if(count >= MAX_SUPPRESSED_PARENT_CLOSES)
   {
      for(int k = 1; k < count; k++) g_SuppressedParentCloses[k - 1] = g_SuppressedParentCloses[k];
      count = MAX_SUPPRESSED_PARENT_CLOSES - 1;
      ArrayResize(g_SuppressedParentCloses, count);
   }

   ArrayResize(g_SuppressedParentCloses, count + 1);
   g_SuppressedParentCloses[count].positionId = positionId;
   g_SuppressedParentCloses[count].volume     = volume;
   g_SuppressedParentCloses[count].expiresAt  = now + PARENT_CLOSE_SUPPRESS_SEC;
}

bool ConsumeParentCloseSuppression(ulong positionId, double volume)
{
   datetime now = TimeLocal();
   int count = ArraySize(g_SuppressedParentCloses);
   for(int i = 0; i < count; i++)
   {
      if(g_SuppressedParentCloses[i].expiresAt < now) continue;
      if(g_SuppressedParentCloses[i].positionId == positionId &&
         (g_SuppressedParentCloses[i].volume <= 0.0 || MathAbs(g_SuppressedParentCloses[i].volume - volume) < 1e-4))
      {
         int last = count - 1;
         if(i != last) g_SuppressedParentCloses[i] = g_SuppressedParentCloses[last];
         ArrayResize(g_SuppressedParentCloses, last);
         return true;
      }
   }
   return false;
}

void ClearParentCloseSuppression(ulong positionId)
{
   int count = ArraySize(g_SuppressedParentCloses);
   for(int i = count - 1; i >= 0; i--)
   {
      if(g_SuppressedParentCloses[i].positionId == positionId)
      {
         int last = ArraySize(g_SuppressedParentCloses) - 1;
         if(i != last) g_SuppressedParentCloses[i] = g_SuppressedParentCloses[last];
         ArrayResize(g_SuppressedParentCloses, last);
      }
   }
}

string MapDealReasonToString(long dealReason)
{
   if(dealReason == DEAL_REASON_SL)     return "SL";
   if(dealReason == DEAL_REASON_TP)     return "TP";
   if(dealReason == DEAL_REASON_SO)     return "STOP_OUT";
   if(dealReason == DEAL_REASON_CLIENT) return "MANUAL_CLIENT";
   if(dealReason == DEAL_REASON_MOBILE) return "MANUAL_MOBILE";
   if(dealReason == DEAL_REASON_WEB)    return "MANUAL_WEB";
   if(dealReason == DEAL_REASON_EXPERT) return "EXPERT";
   return "OTHER";
}

//+------------------------------------------------------------------+
//| Internal Parent-Child Mapping Store (replaces MT5 comments)      |
//+------------------------------------------------------------------+
int FindMappingIndexByParent(ulong parentTicket)
{
   if(parentTicket == 0) return -1;
   int count = ArraySize(g_LocalMappings);
   for(int i = 0; i < count; i++)
   {
      if(g_LocalMappings[i].parentTicket == parentTicket) return i;
   }
   return -1;
}

int FindMappingIndexByChildOrPos(ulong childOrPosId)
{
   if(childOrPosId == 0) return -1;
   int count = ArraySize(g_LocalMappings);
   int closedFallbackIdx = -1;
   for(int i = 0; i < count; i++)
   {
      bool matches = (g_LocalMappings[i].childTicket == childOrPosId) ||
                     (g_LocalMappings[i].positionId > 0 && (ulong)g_LocalMappings[i].positionId == childOrPosId);
      if(matches)
      {
         if(g_LocalMappings[i].isOpen) return i;
         closedFallbackIdx = i;
      }
   }
   return closedFallbackIdx;
}

void UpsertLocalMapping(ulong parentTicket, ulong childTicket, long positionId, string symbol, double remainingLots, bool isOpen)
{
   int idx = (parentTicket > 0) ? FindMappingIndexByParent(parentTicket) : -1;
   if(idx < 0 && childTicket > 0) idx = FindMappingIndexByChildOrPos(childTicket);
   if(idx < 0 && positionId > 0) idx = FindMappingIndexByChildOrPos((ulong)positionId);

   if(idx < 0)
   {
      int count = ArraySize(g_LocalMappings);
      if(count >= MAX_LOCAL_MAPPINGS)
      {
         // Prefer evicting the oldest closed mapping so active positions remain tracked
         int evictIdx = 0;
         datetime oldestTime = g_LocalMappings[0].updatedAt;
         bool foundClosed = !g_LocalMappings[0].isOpen;
         for(int i = 1; i < count; i++)
         {
            if(!g_LocalMappings[i].isOpen)
            {
               if(!foundClosed || g_LocalMappings[i].updatedAt < oldestTime)
               {
                  foundClosed = true;
                  oldestTime = g_LocalMappings[i].updatedAt;
                  evictIdx = i;
               }
            }
            else if(!foundClosed && g_LocalMappings[i].updatedAt < oldestTime)
            {
               oldestTime = g_LocalMappings[i].updatedAt;
               evictIdx = i;
            }
         }
         int last = count - 1;
         if(evictIdx != last) g_LocalMappings[evictIdx] = g_LocalMappings[last];
         ArrayResize(g_LocalMappings, last);
         count = last;
      }
      ArrayResize(g_LocalMappings, count + 1);
      idx = count;
      g_LocalMappings[idx].parentTicket = 0;
      g_LocalMappings[idx].childTicket  = 0;
      g_LocalMappings[idx].positionId   = 0;
      g_LocalMappings[idx].symbol       = "";
   }

   if(parentTicket > 0) g_LocalMappings[idx].parentTicket = parentTicket;
   if(childTicket > 0)  g_LocalMappings[idx].childTicket  = childTicket;
   if(positionId > 0)   g_LocalMappings[idx].positionId   = positionId;
   if(StringLen(symbol) > 0) g_LocalMappings[idx].symbol  = symbol;
   g_LocalMappings[idx].remainingLots = remainingLots;
   g_LocalMappings[idx].isOpen        = isOpen;
   g_LocalMappings[idx].updatedAt     = TimeLocal();

   PersistMappingsToDisk();
}

//+------------------------------------------------------------------+
//| Helper: Select unique open EA position by POSITION_IDENTIFIER    |
//+------------------------------------------------------------------+
int CountOpenPositionsByIdentifier(long posId, ulong &firstMatchedTicket)
{
   firstMatchedTicket = 0;
   if(posId <= 0) return 0;

   int total = PositionsTotal();
   int matchCount = 0;
   for(int i = 0; i < total; i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetInteger(POSITION_MAGIC) != (long)InpMagicNumber) continue;

      if(PositionGetInteger(POSITION_IDENTIFIER) == posId)
      {
         if(matchCount == 0) firstMatchedTicket = ticket;
         matchCount++;
      }
   }
   return matchCount;
}

ulong FindUniqueOpenPositionByIdentifier(long posId)
{
   ulong matchedTicket = 0;
   int matchCount = CountOpenPositionsByIdentifier(posId, matchedTicket);
   if(matchCount == 1) return matchedTicket;
   if(matchCount > 1)
   {
      PrintFormat("[TradeSync Receiver] SAFETY ALERT: Ambiguous match (%d child positions matched POSITION_IDENTIFIER #%I64d). Refusing to guess.",
                  matchCount, posId);
   }
   return 0;
}

bool SelectOpenPositionByTicketOrId(ulong ticket, long posId)
{
   if(ticket > 0 && PositionSelectByTicket(ticket))
   {
      if(PositionGetInteger(POSITION_MAGIC) == (long)InpMagicNumber) return true;
   }
   if(posId > 0)
   {
      ulong found = FindUniqueOpenPositionByIdentifier(posId);
      if(found > 0 && PositionSelectByTicket(found))
      {
         return (PositionGetInteger(POSITION_MAGIC) == (long)InpMagicNumber);
      }
   }
   return false;
}

bool HasEaEntryDealInPositionHistory(long posId)
{
   if(posId <= 0) return false;
   if(!HistorySelectByPosition(posId)) return false;

   int totalDeals = HistoryDealsTotal();
   for(int i = 0; i < totalDeals; i++)
   {
      ulong dt = HistoryDealGetTicket(i);
      if(dt == 0) continue;
      if(HistoryDealGetInteger(dt, DEAL_ENTRY) == DEAL_ENTRY_IN)
      {
         if((ulong)HistoryDealGetInteger(dt, DEAL_MAGIC) == InpMagicNumber)
         {
            return true;
         }
      }
   }
   return false;
}

//+------------------------------------------------------------------+
//| Resolve live EA-owned child position with verified mapping fallback |
//| Handles direct ticket, local mapping, and ORDER_POSITION_ID      |
//+------------------------------------------------------------------+
bool ResolveChildPositionForAction(ulong requestedChildTicket,
                                   ulong parentTicket,
                                   ulong &resolvedTicket,
                                   long &resolvedPosId,
                                   int &errCode,
                                   string &errMsg)
{
   resolvedTicket = 0;
   resolvedPosId  = 0;
   errCode        = 10004;
   errMsg         = "Child position not found";

   int mapByParent = (parentTicket > 0) ? FindMappingIndexByParent(parentTicket) : -1;
   int mapByChild  = (requestedChildTicket > 0) ? FindMappingIndexByChildOrPos(requestedChildTicket) : -1;

   // Reject explicit ticket conflicts against stored parent-child correlation
   if(parentTicket > 0 && mapByChild >= 0 &&
      g_LocalMappings[mapByChild].parentTicket > 0 &&
      g_LocalMappings[mapByChild].parentTicket != parentTicket)
   {
      errCode = 10007;
      errMsg  = StringFormat("Child position #%I64u is mapped to a different parent trade (#%I64u != #%I64u)",
                             requestedChildTicket, g_LocalMappings[mapByChild].parentTicket, parentTicket);
      return false;
   }

   // 1. Direct ticket selection (with strict magic verification)
   if(requestedChildTicket > 0 && PositionSelectByTicket(requestedChildTicket))
   {
      if(PositionGetInteger(POSITION_MAGIC) != (long)InpMagicNumber)
      {
         errCode = 10005;
         errMsg  = "Position magic number mismatch. Unrelated trade protected.";
         return false;
      }
      resolvedTicket = requestedChildTicket;
      resolvedPosId  = PositionGetInteger(POSITION_IDENTIFIER);
      if(parentTicket > 0 && mapByParent < 0)
      {
         UpsertLocalMapping(parentTicket, resolvedTicket, resolvedPosId,
                            PositionGetString(POSITION_SYMBOL), PositionGetDouble(POSITION_VOLUME), true);
      }
      return true;
   }

   // 2. Local parent-child mapping fallback (handles 0 or stale/netted childTicket)
   int mIdx = (mapByParent >= 0) ? mapByParent : mapByChild;
   if(mIdx >= 0)
   {
      ulong mappedTicket = g_LocalMappings[mIdx].childTicket;
      if(mappedTicket > 0 && PositionSelectByTicket(mappedTicket))
      {
         if(PositionGetInteger(POSITION_MAGIC) != (long)InpMagicNumber)
         {
            errCode = 10005;
            errMsg  = "Mapped child position magic number mismatch. Unrelated trade protected.";
            return false;
         }
         resolvedTicket = mappedTicket;
         resolvedPosId  = PositionGetInteger(POSITION_IDENTIFIER);
         return true;
      }

      long mappedPosId = g_LocalMappings[mIdx].positionId;
      if(mappedPosId > 0)
      {
         ulong foundById = FindUniqueOpenPositionByIdentifier(mappedPosId);
         if(foundById > 0 && PositionSelectByTicket(foundById))
         {
            resolvedTicket = foundById;
            resolvedPosId  = PositionGetInteger(POSITION_IDENTIFIER);
            UpsertLocalMapping(parentTicket > 0 ? parentTicket : g_LocalMappings[mIdx].parentTicket,
                               resolvedTicket, resolvedPosId,
                               PositionGetString(POSITION_SYMBOL), PositionGetDouble(POSITION_VOLUME), true);
            return true;
         }
      }
   }

   // 3. Broker order-history fallback if requestedChildTicket was an order ticket
   if(requestedChildTicket > 0 && HistoryOrderSelect(requestedChildTicket))
   {
      ulong ordMagic = (ulong)HistoryOrderGetInteger(requestedChildTicket, ORDER_MAGIC);
      if(ordMagic == InpMagicNumber)
      {
         long ordPosId = HistoryOrderGetInteger(requestedChildTicket, ORDER_POSITION_ID);
         if(ordPosId > 0)
         {
            if(PositionSelectByTicket((ulong)ordPosId) &&
               PositionGetInteger(POSITION_MAGIC) == (long)InpMagicNumber)
            {
               resolvedTicket = (ulong)PositionGetInteger(POSITION_TICKET);
               resolvedPosId  = ordPosId;
               if(parentTicket > 0)
               {
                  UpsertLocalMapping(parentTicket, resolvedTicket, resolvedPosId,
                                     PositionGetString(POSITION_SYMBOL), PositionGetDouble(POSITION_VOLUME), true);
               }
               return true;
            }
            ulong foundByOrdPos = FindUniqueOpenPositionByIdentifier(ordPosId);
            if(foundByOrdPos > 0 && PositionSelectByTicket(foundByOrdPos))
            {
               resolvedTicket = foundByOrdPos;
               resolvedPosId  = ordPosId;
               if(parentTicket > 0)
               {
                  UpsertLocalMapping(parentTicket, resolvedTicket, resolvedPosId,
                                     PositionGetString(POSITION_SYMBOL), PositionGetDouble(POSITION_VOLUME), true);
               }
               return true;
            }
         }
      }
      else if(ordMagic != 0)
      {
         errCode = 10005;
         errMsg  = "Order magic number mismatch. Unrelated trade protected.";
         return false;
      }
   }

   if(parentTicket == 0 && requestedChildTicket == 0)
   {
      errCode = 10004;
      errMsg  = "Missing child and parent ticket identifiers.";
   }
   return false;
}

//+------------------------------------------------------------------+
//| Verify via broker deal history that a mapped child trade closed  |
//| Prevents marking CLOSE EXECUTED when no close deal actually exists|
//+------------------------------------------------------------------+
bool VerifyClosedPositionInHistory(ulong parentTicket,
                                   ulong requestedChildTicket,
                                   ulong &verifiedTicket,
                                   double &closePrice,
                                   double &realizedProfit,
                                   double &commission,
                                   double &swap,
                                   double &executedLots)
{
   verifiedTicket = requestedChildTicket;
   closePrice     = 0.0;
   realizedProfit = 0.0;
   commission     = 0.0;
   swap           = 0.0;
   executedLots   = 0.0;

   int mapByParent = (parentTicket > 0) ? FindMappingIndexByParent(parentTicket) : -1;
   int mapByChild  = (requestedChildTicket > 0) ? FindMappingIndexByChildOrPos(requestedChildTicket) : -1;
   int mIdx        = (mapByParent >= 0) ? mapByParent : mapByChild;

   long candidatePosId = 0;
   if(mIdx >= 0)
   {
      if(parentTicket > 0 && g_LocalMappings[mIdx].parentTicket > 0 &&
         g_LocalMappings[mIdx].parentTicket != parentTicket)
      {
         return false;
      }
      candidatePosId = (g_LocalMappings[mIdx].positionId > 0)
         ? g_LocalMappings[mIdx].positionId
         : (long)g_LocalMappings[mIdx].childTicket;
      if(g_LocalMappings[mIdx].childTicket > 0)
      {
         verifiedTicket = g_LocalMappings[mIdx].childTicket;
      }
   }
   else if(requestedChildTicket > 0)
   {
      if(HistoryOrderSelect(requestedChildTicket) &&
         (ulong)HistoryOrderGetInteger(requestedChildTicket, ORDER_MAGIC) == InpMagicNumber)
      {
         long ordPosId = HistoryOrderGetInteger(requestedChildTicket, ORDER_POSITION_ID);
         if(ordPosId > 0) candidatePosId = ordPosId;
      }
      if(candidatePosId <= 0 && HasEaEntryDealInPositionHistory((long)requestedChildTicket))
      {
         candidatePosId = (long)requestedChildTicket;
      }
   }

   if(candidatePosId <= 0) return false;

   // Ensure position is genuinely closed (not still open under another ticket)
   if(SelectOpenPositionByTicketOrId(verifiedTicket, candidatePosId))
   {
      return false;
   }

   if(!HistorySelectByPosition(candidatePosId)) return false;

   int totalDeals = HistoryDealsTotal();
   bool hasEaEntry = false;
   bool hasAlienEntry = false;
   int outDeals = 0;

   for(int i = 0; i < totalDeals; i++)
   {
      ulong dt = HistoryDealGetTicket(i);
      if(dt == 0) continue;
      long de = HistoryDealGetInteger(dt, DEAL_ENTRY);
      ulong dm = (ulong)HistoryDealGetInteger(dt, DEAL_MAGIC);

      if(de == DEAL_ENTRY_IN)
      {
         if(dm == InpMagicNumber) hasEaEntry = true;
         else if(dm != 0) hasAlienEntry = true;
      }
      else if(de == DEAL_ENTRY_OUT || de == DEAL_ENTRY_OUT_BY)
      {
         outDeals++;
         executedLots   += HistoryDealGetDouble(dt, DEAL_VOLUME);
         realizedProfit += HistoryDealGetDouble(dt, DEAL_PROFIT);
         commission     += HistoryDealGetDouble(dt, DEAL_COMMISSION);
         swap           += HistoryDealGetDouble(dt, DEAL_SWAP);
         double px = HistoryDealGetDouble(dt, DEAL_PRICE);
         if(px > 0.0) closePrice = px;
      }
   }

   if(hasAlienEntry) return false;
   if(!(hasEaEntry || mIdx >= 0) || outDeals == 0) return false;

   if(verifiedTicket == 0) verifiedTicket = (ulong)candidatePosId;
   if(parentTicket > 0 || mIdx >= 0)
   {
      ulong pTicket = (parentTicket > 0) ? parentTicket : g_LocalMappings[mIdx].parentTicket;
      string sym = (mIdx >= 0) ? g_LocalMappings[mIdx].symbol : "";
      UpsertLocalMapping(pTicket, verifiedTicket, candidatePosId, sym, 0.0, false);
   }
   return true;
}

//+------------------------------------------------------------------+
//| Escape special characters for safe JSON string serialization     |
//+------------------------------------------------------------------+
string EscapeJsonString(string raw)
{
   string out = "";
   int len = StringLen(raw);
   for(int i = 0; i < len; i++)
   {
      ushort c = StringGetCharacter(raw, i);
      if(c == '\\')      out += "\\\\";
      else if(c == '\"') out += "\\\"";
      else if(c == '\n') out += "\\n";
      else if(c == '\r') out += "\\r";
      else if(c == '\t') out += "\\t";
      else if(c >= 32)   out += ShortToString(c);
   }
   return out;
}

//+------------------------------------------------------------------+
//| Lookup & store processed instructions to prevent re-execution    |
//+------------------------------------------------------------------+
int FindProcessedInstructionIndex(string instructionId)
{
   if(StringLen(instructionId) == 0) return -1;
   int size = ArraySize(g_ProcessedCache);
   for(int i = 0; i < size; i++)
   {
      if(g_ProcessedCache[i].instructionId == instructionId)
      {
         return i;
      }
   }
   return -1;
}

void RecordProcessedInstruction(string instructionId, string status, ulong childTicket, double fillPrice, int errCode, string errMsg, uint latencyMs,
                                double executedLots = 0.0, double closePrice = 0.0, bool hasRealizedProfit = false, double realizedProfit = 0.0, double commission = 0.0, double swap = 0.0)
{
   if(StringLen(instructionId) == 0) return;

   int existingIdx = FindProcessedInstructionIndex(instructionId);
   int targetIdx = existingIdx;
   if(targetIdx < 0)
   {
      int currentSize = ArraySize(g_ProcessedCache);
      if(currentSize < MAX_PROCESSED_CACHE)
      {
         ArrayResize(g_ProcessedCache, currentSize + 1);
         targetIdx = currentSize;
      }
      else
      {
         targetIdx = g_ProcessedWriteIdx % MAX_PROCESSED_CACHE;
         g_ProcessedWriteIdx = (g_ProcessedWriteIdx + 1) % MAX_PROCESSED_CACHE;
      }
   }

   g_ProcessedCache[targetIdx].instructionId     = instructionId;
   g_ProcessedCache[targetIdx].status            = status;
   g_ProcessedCache[targetIdx].childTicket       = childTicket;
   g_ProcessedCache[targetIdx].fillPrice         = fillPrice;
   g_ProcessedCache[targetIdx].errCode           = errCode;
   g_ProcessedCache[targetIdx].errMsg            = errMsg;
   g_ProcessedCache[targetIdx].latencyMs         = latencyMs;
   g_ProcessedCache[targetIdx].executedLots      = executedLots;
   g_ProcessedCache[targetIdx].closePrice        = closePrice;
   g_ProcessedCache[targetIdx].hasRealizedProfit = hasRealizedProfit;
   g_ProcessedCache[targetIdx].realizedProfit    = realizedProfit;
   g_ProcessedCache[targetIdx].commission        = commission;
   g_ProcessedCache[targetIdx].swap              = swap;
   g_ProcessedCache[targetIdx].recordedAt        = TimeLocal();

   PersistProcessedCacheToDisk();
}

//+------------------------------------------------------------------+
//| Execute a single instruction object received from bridge         |
//+------------------------------------------------------------------+
void ExecuteSingleInstruction(string instJson)
{
   if(!EnsureDemoAccount("ExecuteSingleInstruction")) return;

   string instructionId = ExtractJsonString(instJson, "instructionId");
   string action        = ExtractJsonString(instJson, "action");
   string symbol        = ExtractJsonString(instJson, "symbol");
   string orderType     = ExtractJsonString(instJson, "orderType");
   double lots          = ExtractJsonDouble(instJson, "lots");
   ulong  parentTicket  = ExtractJsonUlong(instJson, "parentTicket");
   ulong  childTicket   = ExtractJsonUlong(instJson, "childTicket");
   double slippageMaxPips = ExtractJsonDouble(instJson, "slippageMaxPips");
   ulong  maxSlipPoints = (slippageMaxPips > 0.0)
      ? (ulong)MathMin((double)InpMaxSlippagePoints, MathMax(1.0, slippageMaxPips * 10.0))
      : InpMaxSlippagePoints;

   // Distinguish explicit SL/TP presence vs omission
   bool hasSL = false;
   if(HasJsonKey(instJson, "hasSL"))
      hasSL = ExtractJsonBool(instJson, "hasSL", false);
   else if(HasJsonKey(instJson, "hasSl"))
      hasSL = ExtractJsonBool(instJson, "hasSl", false);
   else if(HasJsonKey(instJson, "sl"))
      hasSL = true;

   bool hasTP = false;
   if(HasJsonKey(instJson, "hasTP"))
      hasTP = ExtractJsonBool(instJson, "hasTP", false);
   else if(HasJsonKey(instJson, "hasTp"))
      hasTP = ExtractJsonBool(instJson, "hasTp", false);
   else if(HasJsonKey(instJson, "tp"))
      hasTP = true;

   double sl = hasSL ? ExtractJsonDouble(instJson, "sl") : 0.0;
   double tp = hasTP ? ExtractJsonDouble(instJson, "tp") : 0.0;

   if(StringLen(instructionId) == 0 || StringLen(action) == 0)
   {
      Print("[TradeSync Receiver] Rejected malformed instruction: missing instructionId or action.");
      return;
   }

   // Duplicate instruction delivery guard: never execute the same instructionId twice
   int processedIdx = FindProcessedInstructionIndex(instructionId);
   if(processedIdx >= 0)
   {
      ProcessedInstructionRecord cached = g_ProcessedCache[processedIdx];
      PrintFormat("[TradeSync Receiver] DUPLICATE INSTRUCTION GUARD: Instruction %s already processed (%s, ticket #%I64u). Skipping re-execution and ensuring ACK delivery.",
                  instructionId, cached.status, cached.childTicket);
      QueueOrRetryExistingAck(cached.instructionId, cached.status, cached.childTicket, cached.fillPrice, cached.errCode, cached.errMsg, cached.latencyMs,
                              cached.executedLots, cached.closePrice, cached.hasRealizedProfit, cached.realizedProfit, cached.commission, cached.swap);
      return;
   }

   uint startTicks = GetTickCount();

   // =================================================================
   // 1. ACTION: OPEN NEW ORDER
   // =================================================================
   if(action == "OPEN")
   {
      // Validation: reject incomplete or ambiguous instructions
      if(StringLen(symbol) == 0 || (orderType != "BUY" && orderType != "SELL") || lots <= 0.0 || parentTicket == 0)
      {
         PrintFormat("[TradeSync Receiver] REJECTED MALFORMED OPEN: InstId=%s sym=%s type=%s lots=%.2f parentTicket=%I64u",
                     instructionId, symbol, orderType, lots, parentTicket);
         SendAck(instructionId, "FAILED", 0, 0.0, 10006, "Malformed OPEN instruction payload (missing symbol/lots/parentTicket)", GetTickCount() - startTicks);
         return;
      }

      // Duplicate position guard via internal parent-child mapping + live position check
      int existingMapIdx = FindMappingIndexByParent(parentTicket);
      if(existingMapIdx >= 0 && g_LocalMappings[existingMapIdx].isOpen)
      {
         ulong existingChildTicket = g_LocalMappings[existingMapIdx].childTicket;
         long existingPosId = g_LocalMappings[existingMapIdx].positionId;
         if(existingPosId > 0)
         {
            ulong matchedLive = 0;
            int liveCount = CountOpenPositionsByIdentifier(existingPosId, matchedLive);
            if(liveCount > 1)
            {
               PrintFormat("[TradeSync Receiver] SAFETY ALERT: %d child positions already match parent ticket #%I64u. Aborting duplicate OPEN.",
                           liveCount, parentTicket);
               SendAck(instructionId, "FAILED", matchedLive, 0.0, 10008,
                       "Duplicate OPEN aborted: multiple child positions already exist for parent ticket",
                       GetTickCount() - startTicks);
               return;
            }
            if(liveCount == 1 && matchedLive > 0)
            {
               PrintFormat("[TradeSync Receiver] DUPLICATE OPEN GUARD: Child position #%I64u already exists for parent ticket #%I64u. Skipping duplicate order.",
                           matchedLive, parentTicket);
               SendAck(instructionId, "EXECUTED", matchedLive, 0.0, 10000,
                       "Duplicate OPEN prevented: child position already open for parent ticket",
                       GetTickCount() - startTicks);
               return;
            }
         }
         if(existingChildTicket > 0 && PositionSelectByTicket(existingChildTicket) &&
            PositionGetInteger(POSITION_MAGIC) == (long)InpMagicNumber)
         {
            PrintFormat("[TradeSync Receiver] DUPLICATE OPEN GUARD: Child position #%I64u already exists for parent ticket #%I64u. Skipping duplicate order.",
                        existingChildTicket, parentTicket);
            SendAck(instructionId, "EXECUTED", existingChildTicket, 0.0, 10000,
                    "Duplicate OPEN prevented: child position already open for parent ticket",
                    GetTickCount() - startTicks);
            return;
         }
      }

      // Select symbol in Market Watch if not active
      if(!SymbolSelect(symbol, true))
      {
         SendAck(instructionId, "FAILED", 0, 0.0, 10001, "Symbol not supported by broker: " + symbol, GetTickCount() - startTicks);
         return;
      }

      // Safely configure and validate broker-supported filling mode
      if(!ApplyBrokerFillingMode(symbol))
      {
         SendAck(instructionId, "FAILED", 0, 0.0, 10030,
                 "Unsupported broker filling mode for symbol " + symbol + ". Execution aborted safely.",
                 GetTickCount() - startTicks);
         return;
      }

      // Validate Volume limits against broker (never silently increase below minLot)
      double minLot = SymbolInfoDouble(symbol, SYMBOL_VOLUME_MIN);
      double maxLot = SymbolInfoDouble(symbol, SYMBOL_VOLUME_MAX);
      double lotStep = SymbolInfoDouble(symbol, SYMBOL_VOLUME_STEP);

      if(minLot <= 0.0 || maxLot < minLot || lotStep <= 0.0)
      {
         SendAck(instructionId, "FAILED", 0, 0.0, 10014,
                 StringFormat("Invalid broker volume specs for %s (min=%.4f, max=%.4f, step=%.4f)", symbol, minLot, maxLot, lotStep),
                 GetTickCount() - startTicks);
         return;
      }

      if(lots > maxLot) lots = maxLot;
      if(lotStep > 0) lots = MathFloor((lots + 1e-9) / lotStep) * lotStep;
      if(lots < minLot - 1e-9)
      {
         SendAck(instructionId, "SKIPPED_LOT_LIMIT", 0, 0.0, 10014,
                 StringFormat("Requested volume %.2f below broker minimum %.2f for %s", lots, minLot, symbol),
                 GetTickCount() - startTicks);
         return;
      }

      // Check Free Margin
      double freeMargin = AccountInfoDouble(ACCOUNT_FREEMARGIN);
      if(freeMargin <= 50.0)
      {
         SendAck(instructionId, "REJECTED_MARGIN", 0, 0.0, 10019, "Insufficient free margin on child account", GetTickCount() - startTicks);
         return;
      }

      // Child-visible MT5 comment never exposes parent ticket identifiers
      string tradeComment = BuildSafeChildOrderComment();

      g_Trade.SetDeviationInPoints(maxSlipPoints);
      double openSL = hasSL ? sl : 0.0;
      double openTP = hasTP ? tp : 0.0;
      bool success = false;
      if(orderType == "BUY")
      {
         success = g_Trade.Buy(lots, symbol, 0, openSL, openTP, tradeComment);
      }
      else if(orderType == "SELL")
      {
         success = g_Trade.Sell(lots, symbol, 0, openSL, openTP, tradeComment);
      }
      g_Trade.SetDeviationInPoints(InpMaxSlippagePoints);

      uint latency = GetTickCount() - startTicks;
      uint retcode = g_Trade.ResultRetcode();
      ulong placedTicket = g_Trade.ResultOrder();
      ulong openDealTicket = g_Trade.ResultDeal();
      double fillPrice = g_Trade.ResultPrice();

      if(success && (retcode == TRADE_RETCODE_DONE || retcode == TRADE_RETCODE_PLACED))
      {
         ulong resolvedChildTicket = placedTicket;
         long resolvedPosId = 0;

         if(openDealTicket > 0 && HistoryDealSelect(openDealTicket))
         {
            long dealPosId = HistoryDealGetInteger(openDealTicket, DEAL_POSITION_ID);
            if(dealPosId > 0)
            {
               resolvedPosId = dealPosId;
               if(PositionSelectByTicket((ulong)dealPosId) &&
                  PositionGetInteger(POSITION_MAGIC) == (long)InpMagicNumber)
               {
                  resolvedChildTicket = (ulong)PositionGetInteger(POSITION_TICKET);
               }
               else
               {
                  ulong scanned = FindUniqueOpenPositionByIdentifier(dealPosId);
                  if(scanned > 0) resolvedChildTicket = scanned;
               }
            }
         }

         if(resolvedPosId <= 0 && placedTicket > 0)
         {
            if(PositionSelectByTicket(placedTicket) &&
               PositionGetInteger(POSITION_MAGIC) == (long)InpMagicNumber)
            {
               resolvedChildTicket = placedTicket;
               resolvedPosId = PositionGetInteger(POSITION_IDENTIFIER);
            }
            else if(HistoryOrderSelect(placedTicket))
            {
               long ordPosId = HistoryOrderGetInteger(placedTicket, ORDER_POSITION_ID);
               if(ordPosId > 0)
               {
                  resolvedPosId = ordPosId;
                  ulong scanned = FindUniqueOpenPositionByIdentifier(ordPosId);
                  if(scanned > 0) resolvedChildTicket = scanned;
               }
            }
         }

         if(resolvedPosId <= 0 && resolvedChildTicket > 0)
         {
            resolvedPosId = (long)resolvedChildTicket;
         }

         UpsertLocalMapping(parentTicket, resolvedChildTicket, resolvedPosId, symbol, lots, true);

         if(InpVerboseLogs)
         {
            PrintFormat("[TradeSync Receiver] EXECUTED: %s %s %.2f lots on child ticket #%I64u (PosID #%I64d) @ %.5f (Latency: %u ms)",
                        orderType, symbol, lots, resolvedChildTicket, resolvedPosId, fillPrice, latency);
         }
         SendAck(instructionId, "EXECUTED", resolvedChildTicket, fillPrice, (int)retcode, "OK", latency, lots);
      }
      else
      {
         string errDesc = g_Trade.ResultComment();
         string rejectStatus = MapBrokerRejectStatus(retcode);
         PrintFormat("[TradeSync Receiver] EXECUTION REJECTED (%s): %s (retcode: %u)", rejectStatus, errDesc, retcode);
         SendAck(instructionId, rejectStatus, 0, 0.0, (int)retcode, errDesc, latency);
      }
   }
   // =================================================================
   // 2. ACTION: CLOSE POSITION
   // =================================================================
   else if(action == "CLOSE")
   {
      uint latency = GetTickCount() - startTicks;
      ulong resolvedTicket = 0;
      long resolvedPosId = 0;
      int resolveErrCode = 10004;
      string resolveErrMsg = "Child position not found";

      // 1. Resolve open child position via direct ticket, local mapping, or ORDER_POSITION_ID
      if(!ResolveChildPositionForAction(childTicket, parentTicket, resolvedTicket, resolvedPosId, resolveErrCode, resolveErrMsg))
      {
         if(resolveErrCode == 10005 || resolveErrCode == 10007)
         {
            PrintFormat("[TradeSync Receiver] SAFETY REJECTION: %s (child #%I64u, parent #%I64u)",
                        resolveErrMsg, childTicket, parentTicket);
            SendAck(instructionId, "FAILED", childTicket, 0.0, resolveErrCode, resolveErrMsg, latency);
            return;
         }

         // Position is not currently open: verify actual closure in broker deal history before ACKing EXECUTED
         ulong verifiedTicket = 0;
         double histClosePx = 0.0, histProfit = 0.0, histComm = 0.0, histSwap = 0.0, histLots = 0.0;
         if(VerifyClosedPositionInHistory(parentTicket, childTicket, verifiedTicket,
                                          histClosePx, histProfit, histComm, histSwap, histLots))
         {
            if(InpVerboseLogs)
            {
               PrintFormat("[TradeSync Receiver] CLOSE VERIFIED IN HISTORY: Child #%I64u already closed (%.2f lots @ %.5f, Profit: %.2f)",
                           verifiedTicket, histLots, histClosePx, histProfit);
            }
            SendAck(instructionId, "EXECUTED", verifiedTicket, histClosePx, 10000,
                    "Verified already closed in broker deal history", latency,
                    histLots, histClosePx, true, histProfit, histComm, histSwap);
            return;
         }

         PrintFormat("[TradeSync Receiver] SAFETY REJECTION: Unable to verify open or closed child position (child #%I64u, parent #%I64u). Refusing blind EXECUTED ACK.",
                     childTicket, parentTicket);
         SendAck(instructionId, "FAILED", childTicket, 0.0, 10004,
                 "Child position not found in open positions or verified broker deal history", latency);
         return;
      }

      // Position is selected by ResolveChildPositionForAction and verified to match InpMagicNumber
      childTicket = resolvedTicket;
      double posVolume = PositionGetDouble(POSITION_VOLUME);
      string posSymbol = PositionGetString(POSITION_SYMBOL);
      long posIdentifier = PositionGetInteger(POSITION_IDENTIFIER);
      if(posIdentifier <= 0) posIdentifier = resolvedPosId;

      if(!SymbolSelect(posSymbol, true) || !ApplyBrokerFillingMode(posSymbol))
      {
         SendAck(instructionId, "FAILED", childTicket, 0.0, 10030,
                 "Unsupported broker filling mode for symbol " + posSymbol + ". Close aborted safely.",
                 GetTickCount() - startTicks);
         return;
      }

      double minLot = SymbolInfoDouble(posSymbol, SYMBOL_VOLUME_MIN);
      double maxLot = SymbolInfoDouble(posSymbol, SYMBOL_VOLUME_MAX);
      double lotStep = SymbolInfoDouble(posSymbol, SYMBOL_VOLUME_STEP);
      bool isPartialCloseRequest = (lots > 0.0 && lots < posVolume - 1e-6);
      bool closed = false;
      double targetCloseVolume = posVolume;
      ulong suppressId = (posIdentifier > 0) ? (ulong)posIdentifier : childTicket;

      if(isPartialCloseRequest)
      {
         if(minLot <= 0.0 || maxLot < minLot || lotStep <= 0.0)
         {
            SendAck(instructionId, "FAILED", childTicket, 0.0, 10014,
                    StringFormat("Invalid broker symbol specs for %s partial close (min=%.4f, max=%.4f, step=%.4f)", posSymbol, minLot, maxLot, lotStep),
                    GetTickCount() - startTicks);
            return;
         }

         double closeVol = NormalizeDouble(MathFloor((lots + 1e-9) / lotStep) * lotStep, 4);
         if(closeVol < minLot - 1e-9 || closeVol > maxLot + 1e-9 || closeVol > posVolume + 1e-9)
         {
            SendAck(instructionId, "SKIPPED_LOT_LIMIT", childTicket, 0.0, 10014,
                    StringFormat("Partial close volume %.2f invalid against broker bounds [%.2f..%.2f] or open volume %.2f", closeVol, minLot, maxLot, posVolume),
                    GetTickCount() - startTicks);
            return;
         }

         double remVol = NormalizeDouble(posVolume - closeVol, 4);
         if(remVol > 1e-6 && remVol < minLot - 1e-9)
         {
            SendAck(instructionId, "SKIPPED_LOT_LIMIT", childTicket, 0.0, 10014,
                    StringFormat("Partial close %.2f would leave remainder %.2f below broker minLot %.2f; refusing silent full close.", closeVol, remVol, minLot),
                    GetTickCount() - startTicks);
            return;
         }

         targetCloseVolume = closeVol;
         RegisterParentCloseSuppression(suppressId, targetCloseVolume);
         g_Trade.SetDeviationInPoints(maxSlipPoints);
         closed = g_Trade.PositionClosePartial(childTicket, closeVol, maxSlipPoints);
         g_Trade.SetDeviationInPoints(InpMaxSlippagePoints);
      }
      else
      {
         RegisterParentCloseSuppression(suppressId, targetCloseVolume);
         g_Trade.SetDeviationInPoints(maxSlipPoints);
         closed = g_Trade.PositionClose(childTicket, maxSlipPoints);
         g_Trade.SetDeviationInPoints(InpMaxSlippagePoints);
      }

      latency = GetTickCount() - startTicks;
      uint retcode = g_Trade.ResultRetcode();

      if(closed || retcode == TRADE_RETCODE_DONE)
      {
         double execLots = targetCloseVolume;
         double closePx = g_Trade.ResultPrice();
         double dealProfit = 0.0, dealComm = 0.0, dealSwap = 0.0;
         bool hasDealProfit = false;
         ulong resDeal = g_Trade.ResultDeal();

         if(resDeal > 0 && HistoryDealSelect(resDeal))
         {
            MarkDealProcessed(resDeal);
            ClearParentCloseSuppression(suppressId);
            double dv = HistoryDealGetDouble(resDeal, DEAL_VOLUME);
            double dp = HistoryDealGetDouble(resDeal, DEAL_PRICE);
            if(dv > 0.0) execLots = dv;
            if(dp > 0.0) closePx = dp;
            dealProfit = HistoryDealGetDouble(resDeal, DEAL_PROFIT);
            dealComm   = HistoryDealGetDouble(resDeal, DEAL_COMMISSION);
            dealSwap   = HistoryDealGetDouble(resDeal, DEAL_SWAP);
            hasDealProfit = true;
         }
         else if(posIdentifier > 0 && HistorySelectByPosition(posIdentifier))
         {
            int totalDeals = HistoryDealsTotal();
            for(int d = totalDeals - 1; d >= 0; d--)
            {
               ulong dt = HistoryDealGetTicket(d);
               if(dt == 0) continue;
               long de = HistoryDealGetInteger(dt, DEAL_ENTRY);
               if(de == DEAL_ENTRY_OUT || de == DEAL_ENTRY_OUT_BY)
               {
                  MarkDealProcessed(dt);
                  ClearParentCloseSuppression(suppressId);
                  double dv = HistoryDealGetDouble(dt, DEAL_VOLUME);
                  double dp = HistoryDealGetDouble(dt, DEAL_PRICE);
                  if(dv > 0.0) execLots = dv;
                  if(dp > 0.0) closePx = dp;
                  dealProfit = HistoryDealGetDouble(dt, DEAL_PROFIT);
                  dealComm   = HistoryDealGetDouble(dt, DEAL_COMMISSION);
                  dealSwap   = HistoryDealGetDouble(dt, DEAL_SWAP);
                  hasDealProfit = true;
                  break;
               }
            }
         }

         double remAfterClose = 0.0;
         bool stillOpenAfterClose = false;
         if(SelectOpenPositionByTicketOrId(childTicket, posIdentifier))
         {
            double remVolNow = PositionGetDouble(POSITION_VOLUME);
            if(remVolNow > 0.00001)
            {
               remAfterClose = remVolNow;
               stillOpenAfterClose = true;
            }
         }
         UpsertLocalMapping(parentTicket, childTicket, posIdentifier, posSymbol, remAfterClose, stillOpenAfterClose);

         if(InpVerboseLogs)
         {
            PrintFormat("[TradeSync Receiver] %s child position #%I64u %.2f lots (Profit: %.2f, Latency: %u ms)",
                        isPartialCloseRequest ? "PARTIAL CLOSED" : "CLOSED",
                        childTicket, execLots, dealProfit, latency);
         }
         SendAck(instructionId, "EXECUTED", childTicket, closePx, (int)retcode,
                 isPartialCloseRequest ? "Partial close executed" : "Closed successfully", latency,
                 execLots, closePx, hasDealProfit, dealProfit, dealComm, dealSwap);
      }
      else
      {
         ClearParentCloseSuppression(suppressId);
         string errDesc = g_Trade.ResultComment();
         string rejectStatus = MapBrokerRejectStatus(retcode);
         SendAck(instructionId, rejectStatus, childTicket, 0.0, (int)retcode, errDesc, latency);
      }
   }
   // =================================================================
   // 3. ACTION: MODIFY SL/TP
   // =================================================================
   else if(action == "MODIFY")
   {
      uint latency = GetTickCount() - startTicks;
      ulong resolvedTicket = 0;
      long resolvedPosId = 0;
      int resolveErrCode = 10004;
      string resolveErrMsg = "Child position not found for modification";

      if(!ResolveChildPositionForAction(childTicket, parentTicket, resolvedTicket, resolvedPosId, resolveErrCode, resolveErrMsg))
      {
         SendAck(instructionId, "FAILED", childTicket, 0.0, resolveErrCode, resolveErrMsg, latency);
         return;
      }

      childTicket = resolvedTicket;

      // Retrieve current position SL and TP (position is already selected & magic-verified)
      double currentSL = PositionGetDouble(POSITION_SL);
      double currentTP = PositionGetDouble(POSITION_TP);

      // Determine target SL:
      // - Field omitted (hasSL == false): keep existing setting unchanged
      // - Explicit zero (hasSL == true && sl == 0.0): clear setting (0.0)
      // - Positive value (hasSL == true && sl > 0.0): update to target value
      double targetSL = hasSL ? sl : currentSL;

      // Determine target TP:
      // - Field omitted (hasTP == false): keep existing setting unchanged
      // - Explicit zero (hasTP == true && tp == 0.0): clear setting (0.0)
      // - Positive value (hasTP == true && tp > 0.0): update to target value
      double targetTP = hasTP ? tp : currentTP;

      // Check if target SL/TP are already identical to current position
      string posSymbol = PositionGetString(POSITION_SYMBOL);
      double pt = SymbolInfoDouble(posSymbol, SYMBOL_POINT);
      if(pt <= 0.0) pt = 0.00001;

      if(MathAbs(targetSL - currentSL) < pt / 2.0 && MathAbs(targetTP - currentTP) < pt / 2.0)
      {
         if(InpVerboseLogs)
         {
            PrintFormat("[TradeSync Receiver] MODIFY NO-OP: Position #%I64u already has SL=%.5f, TP=%.5f. No broker modify needed.",
                        childTicket, targetSL, targetTP);
         }
         SendAck(instructionId, "EXECUTED", childTicket, 0.0, 10000, "SL/TP already matches target", latency);
         return;
      }

      bool modified = g_Trade.PositionModify(childTicket, targetSL, targetTP);
      latency = GetTickCount() - startTicks;
      uint retcode = g_Trade.ResultRetcode();
      if(modified || retcode == TRADE_RETCODE_DONE)
      {
         if(InpVerboseLogs)
         {
            PrintFormat("[TradeSync Receiver] MODIFIED position #%I64u: SL %.5f -> %.5f, TP %.5f -> %.5f (Retcode: %u, Latency: %u ms)",
                        childTicket, currentSL, targetSL, currentTP, targetTP, retcode, latency);
         }
         SendAck(instructionId, "EXECUTED", childTicket, 0.0, (int)retcode, "SL/TP modified", latency);
      }
      else
      {
         SendAck(instructionId, "FAILED", childTicket, 0.0, (int)retcode, g_Trade.ResultComment(), latency);
      }
   }
   else
   {
      PrintFormat("[TradeSync Receiver] Unsupported instruction action '%s' for instruction %s", action, instructionId);
      SendAck(instructionId, "FAILED", 0, 0.0, 10009, "Unsupported instruction action: " + action, GetTickCount() - startTicks);
   }
}

//+------------------------------------------------------------------+
//| Attempt immediate ACK HTTP POST; classifies retryable failures   |
//+------------------------------------------------------------------+
bool TrySendAckNow(const PendingAckRecord &ack, bool &retryable)
{
   retryable = false;
   if(!EnsureDemoAccount("TrySendAckNow"))
   {
      return false;
   }

   string url = InpServerUrl + "/api/v1/bridge/instructions/ack";
   string dealFields = "";
   if(ack.executedLots > 0.0)
   {
      dealFields += StringFormat(",\"executedLots\":%.2f", ack.executedLots);
   }
   if(ack.closePrice > 0.0)
   {
      dealFields += StringFormat(",\"closePrice\":%.5f", ack.closePrice);
   }
   if(ack.hasRealizedProfit)
   {
      dealFields += StringFormat(",\"realizedProfit\":%.2f,\"commission\":%.2f,\"swap\":%.2f",
                                 ack.realizedProfit, ack.commission, ack.swap);
   }

   string json = StringFormat(
      "{\"account_number\":\"%I64u\",\"instructionId\":\"%s\",\"status\":\"%s\",\"childTicket\":\"%I64u\",\"fillPrice\":%.5f,\"brokerErrorCode\":%d,\"brokerErrorMessage\":\"%s\",\"executionLatencyMs\":%u%s}",
      AccountInfoInteger(ACCOUNT_LOGIN),
      EscapeJsonString(ack.instructionId),
      EscapeJsonString(ack.status),
      ack.childTicket,
      ack.fillPrice,
      ack.errCode,
      EscapeJsonString(ack.errMsg),
      ack.latencyMs,
      dealFields
   );

   char postData[];
   char resultData[];
   string resultHeaders;
   string headers = "Content-Type: application/json\r\n" +
                    "X-Terminal-Token: " + InpTerminalToken + "\r\n" +
                    "X-Account-Number: " + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + "\r\n";

   StringToCharArray(json, postData, 0, WHOLE_ARRAY, CP_UTF8);
   ArrayResize(postData, ArraySize(postData) - 1);

   ResetLastError();
   int res = WebRequest("POST", url, headers, InpRequestTimeoutMs, postData, resultData, resultHeaders);

   if(res >= 200 && res < 300)
   {
      return true;
   }

   if(res == -1)
   {
      int err = GetLastError();
      retryable = (err != 4014);
      PrintFormat("[TradeSync Receiver] ACK WebRequest FAILED for %s (MT5 Error %d, retryable=%s)",
                  ack.instructionId, err, retryable ? "true" : "false");
      return false;
   }

   string responseText = CharArrayToString(resultData, 0, WHOLE_ARRAY, CP_UTF8);
   // 400/401/403/404 are terminal client rejections; 408/429/5xx are transient & retryable
   if(res == 400 || res == 401 || res == 403 || res == 404)
   {
      retryable = false;
      PrintFormat("[TradeSync Receiver] ACK REJECTED (HTTP %d) for %s: %s",
                  res, ack.instructionId, responseText);
      return false;
   }

   retryable = true;
   PrintFormat("[TradeSync Receiver] ACK transient failure (HTTP %d) for %s; will retry. Response: %s",
               res, ack.instructionId, responseText);
   return false;
}

//+------------------------------------------------------------------+
//| Queue ACK for retry if not already queued                        |
//+------------------------------------------------------------------+
void EnqueuePendingAck(const PendingAckRecord &ack)
{
   int count = ArraySize(g_PendingAcks);
   for(int i = 0; i < count; i++)
   {
      if(g_PendingAcks[i].instructionId == ack.instructionId)
      {
         return;
      }
   }

   if(count >= MAX_PENDING_ACKS)
   {
      PrintFormat("[TradeSync Receiver] WARNING: Pending ACK retry queue full (%d). Dropping oldest ACK %s.",
                  MAX_PENDING_ACKS, g_PendingAcks[0].instructionId);
      for(int k = 1; k < count; k++)
      {
         g_PendingAcks[k - 1] = g_PendingAcks[k];
      }
      count = MAX_PENDING_ACKS - 1;
      ArrayResize(g_PendingAcks, count);
   }

   ArrayResize(g_PendingAcks, count + 1);
   g_PendingAcks[count] = ack;
   g_PendingAcks[count].nextRetryAt = TimeLocal() + ACK_RETRY_DELAY_SEC;
}

//+------------------------------------------------------------------+
//| Flush any queued acknowledgements whose retry backoff elapsed    |
//+------------------------------------------------------------------+
void FlushPendingAcks()
{
   int count = ArraySize(g_PendingAcks);
   if(count == 0) return;
   if(!EnsureDemoAccount("FlushPendingAcks")) return;

   datetime now = TimeLocal();
   for(int i = count - 1; i >= 0; i--)
   {
      if(g_PendingAcks[i].nextRetryAt > now) continue;

      g_PendingAcks[i].attempts++;
      bool retryable = false;
      if(TrySendAckNow(g_PendingAcks[i], retryable))
      {
         if(InpVerboseLogs)
         {
            PrintFormat("[TradeSync Receiver] ACK retry SUCCEEDED for %s on attempt #%d",
                        g_PendingAcks[i].instructionId, g_PendingAcks[i].attempts);
         }
         int last = ArraySize(g_PendingAcks) - 1;
         if(i != last) g_PendingAcks[i] = g_PendingAcks[last];
         ArrayResize(g_PendingAcks, last);
      }
      else if(!retryable || g_PendingAcks[i].attempts >= MAX_ACK_RETRIES)
      {
         PrintFormat("[TradeSync Receiver] ACK DROPPED for %s after %d attempts (retryable=%s)",
                     g_PendingAcks[i].instructionId, g_PendingAcks[i].attempts, retryable ? "true" : "false");
         int last = ArraySize(g_PendingAcks) - 1;
         if(i != last) g_PendingAcks[i] = g_PendingAcks[last];
         ArrayResize(g_PendingAcks, last);
      }
      else
      {
         int backoff = ACK_RETRY_DELAY_SEC * MathMin(g_PendingAcks[i].attempts, 15);
         g_PendingAcks[i].nextRetryAt = now + backoff;
      }
   }
}

//+------------------------------------------------------------------+
//| Ensure cached ACK is either already queued or sent now           |
//+------------------------------------------------------------------+
void QueueOrRetryExistingAck(string instructionId, string status, ulong childTicket, double fillPrice, int errCode, string errMsg, uint latencyMs,
                             double executedLots = 0.0, double closePrice = 0.0, bool hasRealizedProfit = false, double realizedProfit = 0.0, double commission = 0.0, double swap = 0.0)
{
   int count = ArraySize(g_PendingAcks);
   for(int i = 0; i < count; i++)
   {
      if(g_PendingAcks[i].instructionId == instructionId)
      {
         return; // Already scheduled for retry
      }
   }

   PendingAckRecord ack;
   ack.instructionId     = instructionId;
   ack.status            = status;
   ack.childTicket       = childTicket;
   ack.fillPrice         = fillPrice;
   ack.errCode           = errCode;
   ack.errMsg            = errMsg;
   ack.latencyMs         = latencyMs;
   ack.executedLots      = executedLots;
   ack.closePrice        = closePrice;
   ack.hasRealizedProfit = hasRealizedProfit;
   ack.realizedProfit    = realizedProfit;
   ack.commission        = commission;
   ack.swap              = swap;
   ack.attempts          = 1;
   ack.nextRetryAt       = TimeLocal();

   bool retryable = false;
   if(!TrySendAckNow(ack, retryable) && retryable)
   {
      EnqueuePendingAck(ack);
   }
}

//+------------------------------------------------------------------+
//| Post Execution Acknowledgment back to TradeSync Bridge API       |
//| Records result locally and retries automatically on failures     |
//+------------------------------------------------------------------+
void SendAck(string instructionId, string status, ulong childTicket, double fillPrice, int errCode, string errMsg, uint latencyMs,
             double executedLots = 0.0, double closePrice = 0.0, bool hasRealizedProfit = false, double realizedProfit = 0.0, double commission = 0.0, double swap = 0.0)
{
   RecordProcessedInstruction(instructionId, status, childTicket, fillPrice, errCode, errMsg, latencyMs,
                              executedLots, closePrice, hasRealizedProfit, realizedProfit, commission, swap);

   PendingAckRecord ack;
   ack.instructionId     = instructionId;
   ack.status            = status;
   ack.childTicket       = childTicket;
   ack.fillPrice         = fillPrice;
   ack.errCode           = errCode;
   ack.errMsg            = errMsg;
   ack.latencyMs         = latencyMs;
   ack.executedLots      = executedLots;
   ack.closePrice        = closePrice;
   ack.hasRealizedProfit = hasRealizedProfit;
   ack.realizedProfit    = realizedProfit;
   ack.commission        = commission;
   ack.swap              = swap;
   ack.attempts          = 1;
   ack.nextRetryAt       = TimeLocal();

   bool retryable = false;
   if(!TrySendAckNow(ack, retryable) && retryable)
   {
      EnqueuePendingAck(ack);
   }
}

//+------------------------------------------------------------------+
//| Child Trade Deal Sync: POST /api/v1/bridge/events/trade-deal     |
//| Reports manual closes & SL/TP exits with bounded retry queue     |
//+------------------------------------------------------------------+
bool TrySendTradeDealNow(const PendingTradeDealRecord &ev, bool &retryable)
{
   retryable = false;
   if(!EnsureDemoAccount("TrySendTradeDealNow"))
   {
      return false;
   }

   string url = InpServerUrl + "/api/v1/bridge/events/trade-deal";
   char postData[];
   char resultData[];
   string resultHeaders;
   string headers = "Content-Type: application/json\r\n" +
                    "X-Terminal-Token: " + InpTerminalToken + "\r\n" +
                    "X-Account-Number: " + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + "\r\n";

   StringToCharArray(ev.payload, postData, 0, WHOLE_ARRAY, CP_UTF8);
   ArrayResize(postData, ArraySize(postData) - 1);

   ResetLastError();
   int res = WebRequest("POST", url, headers, InpRequestTimeoutMs, postData, resultData, resultHeaders);

   if(res >= 200 && res < 300)
   {
      return true;
   }

   if(res == -1)
   {
      int err = GetLastError();
      retryable = (err != 4014);
      PrintFormat("[TradeSync Receiver] Child trade-deal WebRequest FAILED for %s (MT5 Error %d, retryable=%s)",
                  ev.eventTag, err, retryable ? "true" : "false");
      return false;
   }

   string responseText = CharArrayToString(resultData, 0, WHOLE_ARRAY, CP_UTF8);
   if(res == 400 || res == 401 || res == 403 || res == 404)
   {
      retryable = false;
      PrintFormat("[TradeSync Receiver] Child trade-deal REJECTED (HTTP %d) for %s: %s",
                  res, ev.eventTag, responseText);
      return false;
   }

   retryable = true;
   PrintFormat("[TradeSync Receiver] Child trade-deal transient failure (HTTP %d) for %s; will retry. Response: %s",
               res, ev.eventTag, responseText);
   return false;
}

void EnqueuePendingTradeDeal(const PendingTradeDealRecord &ev)
{
   int count = ArraySize(g_PendingTradeDeals);
   for(int i = 0; i < count; i++)
   {
      if(g_PendingTradeDeals[i].dealKey == ev.dealKey)
      {
         return;
      }
   }

   if(count >= MAX_PENDING_TRADE_DEALS)
   {
      PrintFormat("[TradeSync Receiver] WARNING: Pending trade-deal queue full (%d). Dropping oldest %s.",
                  MAX_PENDING_TRADE_DEALS, g_PendingTradeDeals[0].eventTag);
      for(int k = 1; k < count; k++)
      {
         g_PendingTradeDeals[k - 1] = g_PendingTradeDeals[k];
      }
      count = MAX_PENDING_TRADE_DEALS - 1;
      ArrayResize(g_PendingTradeDeals, count);
   }

   ArrayResize(g_PendingTradeDeals, count + 1);
   g_PendingTradeDeals[count] = ev;
   g_PendingTradeDeals[count].nextRetryAt = TimeLocal() + ACK_RETRY_DELAY_SEC;
}

void FlushPendingTradeDeals()
{
   int count = ArraySize(g_PendingTradeDeals);
   if(count == 0) return;
   if(!EnsureDemoAccount("FlushPendingTradeDeals")) return;

   datetime now = TimeLocal();
   for(int i = count - 1; i >= 0; i--)
   {
      if(g_PendingTradeDeals[i].nextRetryAt > now) continue;

      g_PendingTradeDeals[i].attempts++;
      bool retryable = false;
      if(TrySendTradeDealNow(g_PendingTradeDeals[i], retryable))
      {
         if(InpVerboseLogs)
         {
            PrintFormat("[TradeSync Receiver] Child trade-deal retry SUCCEEDED for %s on attempt #%d",
                        g_PendingTradeDeals[i].eventTag, g_PendingTradeDeals[i].attempts);
         }
         int last = ArraySize(g_PendingTradeDeals) - 1;
         if(i != last) g_PendingTradeDeals[i] = g_PendingTradeDeals[last];
         ArrayResize(g_PendingTradeDeals, last);
      }
      else if(!retryable || g_PendingTradeDeals[i].attempts >= MAX_ACK_RETRIES)
      {
         PrintFormat("[TradeSync Receiver] Child trade-deal DROPPED for %s after %d attempts (retryable=%s)",
                     g_PendingTradeDeals[i].eventTag, g_PendingTradeDeals[i].attempts, retryable ? "true" : "false");
         int last = ArraySize(g_PendingTradeDeals) - 1;
         if(i != last) g_PendingTradeDeals[i] = g_PendingTradeDeals[last];
         ArrayResize(g_PendingTradeDeals, last);
      }
      else
      {
         int backoff = ACK_RETRY_DELAY_SEC * MathMin(g_PendingTradeDeals[i].attempts, 15);
         g_PendingTradeDeals[i].nextRetryAt = now + backoff;
      }
   }
}

void SendChildTradeDealEvent(ulong reportedTicket, ulong positionId, ulong dealTicket,
                             string symbol, string closeType, string closeReason,
                             double closedLots, double remainingLots, double closePrice,
                             double realizedProfit, double commission, double swap)
{
   string eventTimestampUtc = FormatUtcIso8601(TimeGMT());
   string payload = StringFormat(
      "{\"account_number\":\"%I64u\",\"ticket\":\"%I64u\",\"positionId\":\"%I64u\",\"dealTicket\":\"%I64u\",\"symbol\":\"%s\",\"closeType\":\"%s\",\"closeReason\":\"%s\",\"closedLots\":%.4f,\"remainingLots\":%.4f,\"closePrice\":%.5f,\"realizedProfit\":%.2f,\"commission\":%.2f,\"swap\":%.2f,\"eventTimestamp\":\"%s\"}",
      AccountInfoInteger(ACCOUNT_LOGIN),
      reportedTicket,
      positionId,
      dealTicket,
      EscapeJsonString(symbol),
      EscapeJsonString(closeType),
      EscapeJsonString(closeReason),
      closedLots,
      remainingLots,
      closePrice,
      realizedProfit,
      commission,
      swap,
      EscapeJsonString(eventTimestampUtc)
   );

   PendingTradeDealRecord ev;
   ev.dealKey     = StringFormat("%I64u_%I64u", positionId, dealTicket);
   ev.payload     = payload;
   ev.eventTag    = StringFormat("%s#%I64u(Deal#%I64u)", closeType, reportedTicket, dealTicket);
   ev.attempts    = 1;
   ev.nextRetryAt = TimeLocal();

   bool retryable = false;
   if(!TrySendTradeDealNow(ev, retryable) && retryable)
   {
      EnqueuePendingTradeDeal(ev);
   }
}

//+------------------------------------------------------------------+
//| Safety Guard: Strictly enforce Demo Account execution only       |
//+------------------------------------------------------------------+
bool EnsureDemoAccount(string context)
{
   long tradeMode = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   string modeName = "UNKNOWN";
   if(tradeMode == ACCOUNT_TRADE_MODE_DEMO) modeName = "DEMO";
   else if(tradeMode == ACCOUNT_TRADE_MODE_CONTEST) modeName = "CONTEST";
   else if(tradeMode == ACCOUNT_TRADE_MODE_REAL) modeName = "REAL";

   if(tradeMode != ACCOUNT_TRADE_MODE_DEMO)
   {
      PrintFormat("[TradeSync Receiver] SAFETY BLOCK (%s): Login=%I64u | Server='%s' | TradeMode=%s (%I64d). This EA is strictly restricted to DEMO accounts.",
                  context,
                  AccountInfoInteger(ACCOUNT_LOGIN),
                  AccountInfoString(ACCOUNT_SERVER),
                  modeName,
                  tradeMode);
      return false;
   }

   if(context == "OnInit")
   {
      PrintFormat("[TradeSync Receiver] Demo check PASSED (%s): Login=%I64u | Server='%s' | TradeMode=%s (%I64d)",
                  context,
                  AccountInfoInteger(ACCOUNT_LOGIN),
                  AccountInfoString(ACCOUNT_SERVER),
                  modeName,
                  tradeMode);
   }
   return true;
}

//+------------------------------------------------------------------+
//| Helper: Map MT5 broker retcodes to valid TradeSync ACK statuses  |
//+------------------------------------------------------------------+
string MapBrokerRejectStatus(uint retcode)
{
   if(retcode == TRADE_RETCODE_NO_MONEY) return "REJECTED_MARGIN";
   if(retcode == TRADE_RETCODE_PRICE_OFF || retcode == TRADE_RETCODE_REQUOTE) return "REJECTED_OFF_QUOTES";
   if(retcode == TRADE_RETCODE_INVALID_VOLUME) return "SKIPPED_LOT_LIMIT";
   return "FAILED";
}

//+------------------------------------------------------------------+
//| Helper: Format UTC datetime as strict ISO-8601 string            |
//+------------------------------------------------------------------+
string FormatUtcIso8601(datetime utcTime)
{
   if(utcTime <= 0) utcTime = TimeGMT();
   MqlDateTime dt;
   TimeToStruct(utcTime, dt);
   return StringFormat("%04d-%02d-%02dT%02d:%02d:%02dZ",
                       dt.year, dt.mon, dt.day, dt.hour, dt.min, dt.sec);
}

//+------------------------------------------------------------------+
//| Helper: Build verified broker symbolSpecs JSON for heartbeat     |
//+------------------------------------------------------------------+
bool AppendSymbolSpecEntry(string sym, string &seen[], int &seenCount, string &entriesJson)
{
   if(StringLen(sym) == 0 || seenCount >= MAX_SYMBOL_SPECS) return false;

   for(int i = 0; i < seenCount; i++)
   {
      if(seen[i] == sym) return false;
   }

   double minLot = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double maxLot = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   double lotStep = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   if(minLot <= 0.0 || maxLot < minLot || lotStep <= 0.0)
   {
      return false;
   }

   double contractSize = SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE);
   long digits = SymbolInfoInteger(sym, SYMBOL_DIGITS);

   ArrayResize(seen, seenCount + 1);
   seen[seenCount++] = sym;

   string entry = StringFormat(
      "\"%s\":{\"minLot\":%.4f,\"maxLot\":%.4f,\"lotStep\":%.4f,\"contractSize\":%.2f,\"digits\":%I64d}",
      EscapeJsonString(sym),
      minLot,
      maxLot,
      lotStep,
      contractSize > 0.0 ? contractSize : 100000.0,
      digits >= 0 ? digits : 5
   );

   if(StringLen(entriesJson) > 0) entriesJson += ",";
   entriesJson += entry;
   return true;
}

string BuildSymbolSpecsJson()
{
   string seen[];
   int seenCount = 0;
   string entriesJson = "";

   // 1. Prioritize active chart symbol
   AppendSymbolSpecEntry(_Symbol, seen, seenCount, entriesJson);

   // 2. Include all open child position symbols
   int posTotal = PositionsTotal();
   for(int p = 0; p < posTotal && seenCount < MAX_SYMBOL_SPECS; p++)
   {
      ulong ticket = PositionGetTicket(p);
      if(ticket == 0) continue;
      AppendSymbolSpecEntry(PositionGetString(POSITION_SYMBOL), seen, seenCount, entriesJson);
   }

   // 3. Include selected Market Watch symbols up to MAX_SYMBOL_SPECS
   int mwTotal = SymbolsTotal(true);
   for(int m = 0; m < mwTotal && seenCount < MAX_SYMBOL_SPECS; m++)
   {
      AppendSymbolSpecEntry(SymbolName(m, true), seen, seenCount, entriesJson);
   }

   return "{" + entriesJson + "}";
}

//+------------------------------------------------------------------+
//| Helpers: Persist processed instruction cache across reconnects   |
//+------------------------------------------------------------------+
string GetProcessedCacheFilename()
{
   return StringFormat("tradesync_processed_%I64u.txt", AccountInfoInteger(ACCOUNT_LOGIN));
}

string SanitizeCacheField(string s)
{
   StringReplace(s, "\t", " ");
   StringReplace(s, "\r", " ");
   StringReplace(s, "\n", " ");
   return s;
}

void PersistProcessedCacheToDisk()
{
   int size = ArraySize(g_ProcessedCache);
   if(size <= 0) return;

   string filename = GetProcessedCacheFilename();
   int handle = FileOpen(filename, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;

   for(int i = 0; i < size; i++)
   {
      if(StringLen(g_ProcessedCache[i].instructionId) == 0) continue;
      string line = StringFormat(
         "%s\t%s\t%I64u\t%.5f\t%d\t%u\t%.4f\t%.5f\t%d\t%.2f\t%.2f\t%.2f\t%I64d\t%s",
         SanitizeCacheField(g_ProcessedCache[i].instructionId),
         SanitizeCacheField(g_ProcessedCache[i].status),
         g_ProcessedCache[i].childTicket,
         g_ProcessedCache[i].fillPrice,
         g_ProcessedCache[i].errCode,
         g_ProcessedCache[i].latencyMs,
         g_ProcessedCache[i].executedLots,
         g_ProcessedCache[i].closePrice,
         g_ProcessedCache[i].hasRealizedProfit ? 1 : 0,
         g_ProcessedCache[i].realizedProfit,
         g_ProcessedCache[i].commission,
         g_ProcessedCache[i].swap,
         (long)g_ProcessedCache[i].recordedAt,
         SanitizeCacheField(g_ProcessedCache[i].errMsg)
      );
      FileWriteString(handle, line + "\n");
   }
   FileClose(handle);
}

void LoadProcessedCacheFromDisk()
{
   string filename = GetProcessedCacheFilename();
   if(!FileIsExist(filename)) return;

   int handle = FileOpen(filename, FILE_READ | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;

   ArrayResize(g_ProcessedCache, 0);
   ushort delim = StringGetCharacter("\t", 0);

   while(!FileIsEnding(handle) && ArraySize(g_ProcessedCache) < MAX_PROCESSED_CACHE)
   {
      string line = FileReadString(handle);
      if(StringLen(line) == 0) continue;

      string parts[];
      int count = StringSplit(line, delim, parts);
      if(count < 13 || StringLen(parts[0]) == 0) continue;

      int idx = ArraySize(g_ProcessedCache);
      ArrayResize(g_ProcessedCache, idx + 1);
      g_ProcessedCache[idx].instructionId     = parts[0];
      g_ProcessedCache[idx].status            = parts[1];
      g_ProcessedCache[idx].childTicket       = (ulong)StringToInteger(parts[2]);
      g_ProcessedCache[idx].fillPrice         = StringToDouble(parts[3]);
      g_ProcessedCache[idx].errCode           = (int)StringToInteger(parts[4]);
      g_ProcessedCache[idx].latencyMs         = (uint)StringToInteger(parts[5]);
      g_ProcessedCache[idx].executedLots      = StringToDouble(parts[6]);
      g_ProcessedCache[idx].closePrice        = StringToDouble(parts[7]);
      g_ProcessedCache[idx].hasRealizedProfit = (StringToInteger(parts[8]) != 0);
      g_ProcessedCache[idx].realizedProfit    = StringToDouble(parts[9]);
      g_ProcessedCache[idx].commission        = StringToDouble(parts[10]);
      g_ProcessedCache[idx].swap              = StringToDouble(parts[11]);
      g_ProcessedCache[idx].recordedAt        = (datetime)StringToInteger(parts[12]);
      g_ProcessedCache[idx].errMsg            = (count >= 14) ? parts[13] : "";
   }

   FileClose(handle);
   if(ArraySize(g_ProcessedCache) > 0)
   {
      PrintFormat("[TradeSync Receiver] Loaded %d processed instruction IDs from disk cache for reconnect idempotency.",
                  ArraySize(g_ProcessedCache));
   }
}

//+------------------------------------------------------------------+
//| Helpers: Persist internal parent-child position mappings         |
//+------------------------------------------------------------------+
string GetMappingsFilename()
{
   return StringFormat("tradesync_mappings_%I64u.txt", AccountInfoInteger(ACCOUNT_LOGIN));
}

void PersistMappingsToDisk()
{
   int size = ArraySize(g_LocalMappings);
   string filename = GetMappingsFilename();
   int handle = FileOpen(filename, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;

   for(int i = 0; i < size; i++)
   {
      if(g_LocalMappings[i].parentTicket == 0 && g_LocalMappings[i].childTicket == 0 && g_LocalMappings[i].positionId <= 0) continue;
      string line = StringFormat(
         "%I64u\t%I64u\t%I64d\t%s\t%.4f\t%d\t%I64d",
         g_LocalMappings[i].parentTicket,
         g_LocalMappings[i].childTicket,
         g_LocalMappings[i].positionId,
         SanitizeCacheField(g_LocalMappings[i].symbol),
         g_LocalMappings[i].remainingLots,
         g_LocalMappings[i].isOpen ? 1 : 0,
         (long)g_LocalMappings[i].updatedAt
      );
      FileWriteString(handle, line + "\n");
   }
   FileClose(handle);
}

void LoadMappingsFromDisk()
{
   string filename = GetMappingsFilename();
   if(!FileIsExist(filename)) return;

   int handle = FileOpen(filename, FILE_READ | FILE_TXT | FILE_ANSI);
   if(handle == INVALID_HANDLE) return;

   ArrayResize(g_LocalMappings, 0);
   ushort delim = StringGetCharacter("\t", 0);

   while(!FileIsEnding(handle) && ArraySize(g_LocalMappings) < MAX_LOCAL_MAPPINGS)
   {
      string line = FileReadString(handle);
      if(StringLen(line) == 0) continue;

      string parts[];
      int count = StringSplit(line, delim, parts);
      if(count < 6) continue;

      int idx = ArraySize(g_LocalMappings);
      ArrayResize(g_LocalMappings, idx + 1);
      g_LocalMappings[idx].parentTicket  = (ulong)StringToInteger(parts[0]);
      g_LocalMappings[idx].childTicket   = (ulong)StringToInteger(parts[1]);
      g_LocalMappings[idx].positionId    = (long)StringToInteger(parts[2]);
      g_LocalMappings[idx].symbol        = parts[3];
      g_LocalMappings[idx].remainingLots = StringToDouble(parts[4]);
      g_LocalMappings[idx].isOpen        = (StringToInteger(parts[5]) != 0);
      g_LocalMappings[idx].updatedAt     = (count >= 7) ? (datetime)StringToInteger(parts[6]) : TimeLocal();
   }

   FileClose(handle);
   if(ArraySize(g_LocalMappings) > 0)
   {
      PrintFormat("[TradeSync Receiver] Loaded %d internal parent-child position mappings from disk.",
                  ArraySize(g_LocalMappings));
   }
}
