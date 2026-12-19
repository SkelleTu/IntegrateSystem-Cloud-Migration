using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Printing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace AuraLabelPrinter
{
    /// <summary>
    /// AuraPrinter - gateway generico de impressao para Windows.
    ///
    /// Protocolo (WebSocket, JSON texto):
    ///   Cliente -> servidor: WINDOWS_HELLO (impressoras instaladas, padrao,
    ///     papeis e capabilities), PRINT_ACK / PRINT_ERROR (sempre com jobId),
    ///     PONG.
    ///   Servidor -> cliente: PRINT_JOB e PRINT_LABEL (legado), PING.
    ///
    /// PRINT_JOB: { type:"PRINT_JOB", jobId:"...", payload:{
    ///   kind: "escpos" | "text" | "html" | "label" | "drawer",
    ///   dataBase64: "...",          // escpos (raw) / drawer (override)
    ///   text: "...",                // text / label / escpos-texto
    ///   html: "...",                // html (texto extraido, ver abaixo)
    ///   printerName: "...",         // alvo Windows (vazio = padrao)
    ///   paper: { name, widthMm, heightMm, landscape },
    ///   copies: 1,
    ///   target: { type:"windows"|"network", host, port } // rede: TCP 9100
    ///   // label: title/produto, subtitle, lines[], peso, precoKg, total,
    ///   //        nutricao{energia,carbo}, barcode (texto), footer, border
    ///   // drawer: pin (0|1), pulseMs, offMs
    ///   // text: fontName, fontSize, bold, align, cut (so rede)
    /// } }
    ///
    /// Limitacoes honestas:
    ///   - USB/Bluetooth: somente via driver Windows instalado (aparecem como
    ///     impressora do spooler). Nao ha acesso direto USB/Bluetooth aqui.
    ///   - Rede: TCP direto (padrao porta 9100), sem descoberta/mDNS.
    ///   - HTML: NAO renderiza HTML/CSS; extrai o texto e imprime como texto.
    ///     HTML sem texto extraivel retorna PRINT_ERROR.
    ///   - Barcode da etiqueta: impresso como TEXTO legivel, sem simbologia
    ///     (nao e um codigo de barras escaneavel).
    ///   - PRINT_ACK significa "entregue ao spooler/socket", nao confirma
    ///     papel fisicamente impresso (impressora pode estar sem papel etc.).
    ///   - RAW (escpos/drawer via Windows) depende do driver aceitar datatype
    ///     RAW; papel customizado pode ser ajustado/recusado pelo driver.
    ///   - Jobs sao processados em sequencia (um por vez), por seguranca da
    ///     impressora; um job longo atrasa os seguintes e o PING.
    /// </summary>
    class Program
    {
        // URL/token: mesmos nomes de variavel de ambiente de antes.
        private static readonly string wsUrl =
            Environment.GetEnvironmentVariable("AURA_LABELS_WS_URL") ??
            "wss://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app/ws/labels";
        private static readonly string wsToken =
            (Environment.GetEnvironmentVariable("AURA_LABELS_WS_TOKEN") ?? "").Trim();

        // Limites de seguranca.
        private const int MaxMessageBytes = 16 * 1024 * 1024;   // mensagem WS montada
        private const int MaxDrainBytes = 64 * 1024 * 1024;     // alem disso, derruba a conexao
        private const int MaxRawBytes = 8 * 1024 * 1024;        // payload decodificado
        private const int MaxTextChars = 1000000;
        private const int MaxCopies = 50;
        private const int MaxDrawerCopies = 5;
        private const int MaxTextPages = 200;
        private const int NetworkConnectTimeoutMs = 5000;
        private const int NetworkSendTimeoutMs = 15000;
        private const int DefaultNetworkPort = 9100;

        private static readonly SemaphoreSlim SendLock = new SemaphoreSlim(1, 1);
        private static readonly CultureInfo PtBr = new CultureInfo("pt-BR");

        static async Task Main(string[] args)
        {
            Console.WriteLine("=== AURA WINDOWS PRINTER GATEWAY ===");

            // Falha rapido em erro de configuracao (antes: loop de reconexao).
            if (string.IsNullOrWhiteSpace(wsToken))
            {
                Console.WriteLine("ERRO: configure a variavel de ambiente AURA_LABELS_WS_TOKEN antes de iniciar o AuraPrinter.");
                return;
            }
            Uri uri;
            if (!Uri.TryCreate(wsUrl, UriKind.Absolute, out uri) ||
                !(uri.Scheme == "wss" || (uri.Scheme == "ws" && uri.IsLoopback)))
            {
                Console.WriteLine("ERRO: AURA_LABELS_WS_URL deve ser wss:// (ws:// so em loopback, para nao vazar o token).");
                return;
            }

            int backoffSeconds = 5;
            while (true)
            {
                try
                {
                    using (var ws = new ClientWebSocket())
                    {
                        ws.Options.SetRequestHeader("Authorization", "Bearer " + wsToken);
                        ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(30);
                        await ws.ConnectAsync(uri, CancellationToken.None);
                        Console.WriteLine("Conectado com sucesso!");
                        backoffSeconds = 5;

                        await SendJsonAsync(ws, BuildHello());

                        while (ws.State == WebSocketState.Open)
                        {
                            string msg = await ReceiveMessageAsync(ws);
                            if (msg == null)
                                break; // servidor fechou
                            await HandleMessageAsync(ws, msg);
                        }
                    }
                }
                catch (Exception ex)
                {
                    Console.WriteLine("Erro: " + ex.Message);
                }

                Console.WriteLine("Tentando reconectar em " + backoffSeconds + "s...");
                await Task.Delay(backoffSeconds * 1000);
                backoffSeconds = Math.Min(backoffSeconds * 2, 30);
            }
        }

        // ------------------------------------------------------------------
        // WebSocket: recepcao fragmentada, envio serializado
        // ------------------------------------------------------------------

        /// <summary>
        /// Le uma mensagem completa, remontando frames fragmentados (inclusive
        /// UTF-8 partido entre frames: decodifica so no fim). Mensagem acima
        /// do limite e drenada e descartada com PRINT_ERROR; acima do teto de
        /// drenagem a conexao e derrubada. Retorna null se o servidor fechou.
        /// </summary>
        private static async Task<string> ReceiveMessageAsync(ClientWebSocket ws)
        {
            var buffer = new byte[64 * 1024];
            using (var stream = new MemoryStream())
            {
                bool tooLarge = false;
                long total = 0;
                while (true)
                {
                    WebSocketReceiveResult result =
                        await ws.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None);

                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        try
                        {
                            using (var cts = new CancellationTokenSource(2000))
                                await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", cts.Token);
                        }
                        catch { /* fechamento ja em andamento */ }
                        return null;
                    }

                    total += result.Count;
                    if (total > MaxDrainBytes)
                        throw new InvalidOperationException("Mensagem WebSocket excedeu o teto de drenagem; conexao encerrada.");

                    if (result.MessageType == WebSocketMessageType.Text)
                    {
                        if (total > MaxMessageBytes)
                            tooLarge = true; // continua drenando ate o fim da mensagem
                        else
                            stream.Write(buffer, 0, result.Count);
                    }
                    // Frames binarios sao ignorados (protocolo e JSON texto).

                    if (result.EndOfMessage)
                    {
                        if (tooLarge)
                        {
                            await SendJsonAsync(ws, ErrorJson(null,
                                "Mensagem excede o limite de " + (MaxMessageBytes / (1024 * 1024)) + " MB."));
                            return string.Empty;
                        }
                        return Encoding.UTF8.GetString(stream.ToArray());
                    }
                }
            }
        }

        private static async Task SendJsonAsync(ClientWebSocket ws, JObject json)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(json.ToString(Formatting.None));
            await SendLock.WaitAsync();
            try
            {
                if (ws.State == WebSocketState.Open)
                    await ws.SendAsync(new ArraySegment<byte>(bytes),
                        WebSocketMessageType.Text, true, CancellationToken.None);
            }
            finally
            {
                SendLock.Release();
            }
        }

        private static JObject ErrorJson(string jobId, string error)
        {
            var json = new JObject();
            json["type"] = "PRINT_ERROR";
            json["jobId"] = jobId != null ? (JToken)jobId : JValue.CreateNull();
            json["error"] = error;
            return json;
        }

        // ------------------------------------------------------------------
        // Hello: impressoras instaladas / padrao / capabilities
        // ------------------------------------------------------------------

        private static JObject BuildHello()
        {
            var printers = new JArray();
            string defaultPrinter = null;
            try
            {
                var settings = new PrinterSettings();
                if (settings.IsValid && !string.IsNullOrWhiteSpace(settings.PrinterName))
                    defaultPrinter = settings.PrinterName;
            }
            catch { /* sem impressora padrao */ }

            try
            {
                foreach (string name in PrinterSettings.InstalledPrinters)
                {
                    try
                    {
                        printers.Add(DescribePrinter(name, defaultPrinter));
                    }
                    catch
                    {
                        // Impressora quebrada nao pode derrubar o hello inteiro.
                        var broken = new JObject();
                        broken["name"] = name;
                        broken["isDefault"] = string.Equals(name, defaultPrinter, StringComparison.OrdinalIgnoreCase);
                        broken["error"] = "nao foi possivel ler as configuracoes desta impressora";
                        printers.Add(broken);
                    }
                }
            }
            catch { /* spooler indisponivel: hello vai sem impressoras */ }

            var capabilities = new JObject();
            capabilities["kinds"] = new JArray("escpos", "text", "html", "label", "drawer");
            capabilities["targets"] = new JArray("windows", "network");
            capabilities["rawEscPos"] = true;
            capabilities["networkTcp"] = true;
            capabilities["defaultNetworkPort"] = DefaultNetworkPort;
            capabilities["html"] = "text-extracted";       // sem renderizacao HTML/CSS
            capabilities["barcode"] = "text-only";         // sem simbologia escaneavel
            capabilities["drawer"] = true;
            capabilities["configurablePaper"] = true;
            capabilities["usb"] = "via-windows-driver";
            capabilities["bluetooth"] = "via-windows-driver";
            capabilities["maxMessageBytes"] = MaxMessageBytes;
            capabilities["maxRawBytes"] = MaxRawBytes;
            capabilities["maxCopies"] = MaxCopies;

            var hello = new JObject();
            hello["type"] = "WINDOWS_HELLO"; // mesmo tipo de antes (compatibilidade)
            hello["protocol"] = "aura-printer/2";
            hello["gateway"] = "AuraPrinter";
            hello["messageTypes"] = new JArray("PRINT_JOB", "PRINT_LABEL", "PING");
            hello["defaultPrinter"] = defaultPrinter != null ? (JToken)defaultPrinter : JValue.CreateNull();
            hello["printers"] = printers;
            hello["capabilities"] = capabilities;
            return hello;
        }

        private static JObject DescribePrinter(string name, string defaultPrinter)
        {
            var settings = new PrinterSettings();
            settings.PrinterName = name;

            var papers = new JArray();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (PaperSize paper in settings.PaperSizes)
            {
                string key = paper.PaperName + "|" + paper.Width + "x" + paper.Height;
                if (!seen.Add(key))
                    continue;
                var item = new JObject();
                item["name"] = paper.PaperName;
                item["widthMm"] = Math.Round(paper.Width * 25.4 / 100.0, 1);
                item["heightMm"] = Math.Round(paper.Height * 25.4 / 100.0, 1);
                papers.Add(item);
                if (papers.Count >= 64)
                    break;
            }

            var resolutions = new JArray();
            foreach (PrinterResolution resolution in settings.PrinterResolutions)
            {
                var item = new JObject();
                item["xDpi"] = resolution.X;
                item["yDpi"] = resolution.Y;
                resolutions.Add(item);
                if (resolutions.Count >= 8)
                    break;
            }

            var printer = new JObject();
            printer["name"] = name;
            printer["isDefault"] = string.Equals(name, defaultPrinter, StringComparison.OrdinalIgnoreCase);
            printer["isValid"] = settings.IsValid;
            printer["supportsColor"] = settings.SupportsColor;
            printer["canDuplex"] = settings.CanDuplex;
            printer["paperSizes"] = papers;
            printer["resolutions"] = resolutions;
            return printer;
        }

        // ------------------------------------------------------------------
        // Despacho de mensagens
        // ------------------------------------------------------------------

        private static async Task HandleMessageAsync(ClientWebSocket ws, string msg)
        {
            if (string.IsNullOrWhiteSpace(msg))
                return;

            JObject root;
            try
            {
                root = JObject.Parse(msg);
            }
            catch
            {
                await SendJsonAsync(ws, ErrorJson(null, "Mensagem nao e JSON valido."));
                return;
            }

            string type = (GetString(root, "type") ?? "").Trim().ToUpperInvariant();
            JObject payload = root["payload"] as JObject ?? root;
            string jobId = GetString(root, "jobId") ?? GetString(payload, "jobId");

            if (type == "PING")
            {
                var pong = new JObject();
                pong["type"] = "PONG";
                if (jobId != null)
                    pong["jobId"] = jobId;
                await SendJsonAsync(ws, pong);
                return;
            }

            if (type != "PRINT_JOB" && type != "PRINT_LABEL")
            {
                if (jobId != null)
                    await SendJsonAsync(ws, ErrorJson(jobId, "Tipo de mensagem desconhecido: " + type));
                else
                    Console.WriteLine("Mensagem ignorada (tipo desconhecido): " + type);
                return;
            }

            // PRINT_LABEL antigo nao trazia jobId: gera um para o ACK/ERROR
            // sempre carregar jobId (o servidor so correlaciona se enviar o dele).
            if (string.IsNullOrWhiteSpace(jobId))
                jobId = Guid.NewGuid().ToString("N");
            if (jobId.Length > 128)
                jobId = jobId.Substring(0, 128);

            string kind = type == "PRINT_LABEL"
                ? "label"
                : NormalizeKind(GetString(payload, "kind") ?? GetString(root, "kind"));

            try
            {
                Console.WriteLine("Job " + jobId + " recebido: kind=" + (kind ?? "?"));
                JobResult result = await ExecuteJobAsync(jobId, kind, payload);

                var ack = new JObject();
                ack["type"] = "PRINT_ACK";
                ack["jobId"] = jobId;
                ack["status"] = "sent-to-printer"; // spooler/socket, nao papel confirmado
                ack["kind"] = result.Kind;
                ack["copies"] = result.Copies;
                ack["target"] = result.Target;
                ack["mode"] = result.Mode;
                if (result.Bytes.HasValue)
                    ack["bytes"] = result.Bytes.Value;
                if (!string.IsNullOrEmpty(result.Note))
                    ack["note"] = result.Note;
                await SendJsonAsync(ws, ack);
                Console.WriteLine("Job " + jobId + " enviado (" + result.Mode + " -> " + result.Target + ").");
            }
            catch (Exception ex)
            {
                Console.WriteLine("Job " + jobId + " falhou: " + ex.Message);
                await SendJsonAsync(ws, ErrorJson(jobId, ex.Message));
            }
        }

        private static string NormalizeKind(string kind)
        {
            if (string.IsNullOrWhiteSpace(kind))
                return null;
            switch (kind.Trim().ToLowerInvariant())
            {
                case "escpos":
                case "esc-pos":
                case "raw":
                    return "escpos";
                case "text":
                case "texto":
                    return "text";
                case "html":
                    return "html";
                case "label":
                case "etiqueta":
                    return "label";
                case "drawer":
                case "gaveta":
                case "cashdrawer":
                    return "drawer";
                default:
                    return kind.Trim().ToLowerInvariant(); // ExecuteJob rejeita com erro claro
            }
        }

        // ------------------------------------------------------------------
        // Execucao do job
        // ------------------------------------------------------------------

        private class JobResult
        {
            public string Kind;
            public int Copies;
            public string Target;
            public string Mode;
            public long? Bytes;
            public string Note;
        }

        private class TargetInfo
        {
            public bool IsNetwork;
            public string Host;
            public int Port;
            public string PrinterName; // nome canonico instalado (alvo Windows)
            public string Description;
            public string Note;
        }

        private static async Task<JobResult> ExecuteJobAsync(string jobId, string kind, JObject payload)
        {
            if (kind == null)
                throw new ArgumentException("PRINT_JOB sem 'kind' (escpos|text|html|label|drawer).");
            if (kind != "escpos" && kind != "text" && kind != "html" && kind != "label" && kind != "drawer")
                throw new ArgumentException("kind nao suportado: '" + kind + "' (escpos|text|html|label|drawer).");

            int copies = GetInt(payload, "copies", 1);
            if (copies < 1 || copies > MaxCopies)
                throw new ArgumentException("copies fora do limite (1.." + MaxCopies + "): " + copies);
            if (kind == "drawer" && copies > MaxDrawerCopies)
                throw new ArgumentException("copies de drawer fora do limite (1.." + MaxDrawerCopies + "): " + copies);

            TargetInfo target = ResolveTarget(payload);
            var result = new JobResult
            {
                Kind = kind,
                Copies = copies,
                Target = target.Description,
                Note = target.Note
            };

            if (kind == "escpos" || kind == "drawer")
            {
                byte[] bytes = kind == "escpos" ? GetEscPosBytes(payload) : GetDrawerBytes(payload);
                result.Bytes = (long)bytes.Length * copies;
                if (target.IsNetwork)
                {
                    await SendNetworkAsync(target, bytes, copies);
                    result.Mode = kind + "-raw-tcp";
                }
                else
                {
                    PrintRawWindows(target.PrinterName, bytes, copies, "AuraPrinter " + kind + " " + jobId);
                    result.Mode = kind + "-raw-spooler";
                }
                return result;
            }

            // text / html / label
            string text = null;
            List<LabelLine> labelLines = null;
            if (kind == "text")
            {
                text = GetTextContent(payload);
            }
            else if (kind == "html")
            {
                string html = GetString(payload, "html") ?? GetTextContent(payload, allowMissing: true);
                if (string.IsNullOrWhiteSpace(html))
                    throw new ArgumentException("kind=html sem campo 'html'.");
                text = HtmlToText(html);
                if (string.IsNullOrWhiteSpace(text))
                    throw new ArgumentException(
                        "HTML sem texto extraivel. Este gateway nao renderiza HTML/CSS; " +
                        "envie kind=text ou kind=escpos, ou HTML com texto.");
                result.Note = JoinNote(result.Note, "html impresso como texto extraido (sem layout/CSS)");
            }
            else // label
            {
                labelLines = BuildLabelLines(payload);
                if (labelLines.Count == 0)
                    throw new ArgumentException("kind=label sem conteudo (title/produto, lines, text ou barcode).");
                if (HasBarcode(payload))
                    result.Note = JoinNote(result.Note, "barcode impresso como texto (sem simbologia escaneavel)");
            }

            if (target.IsNetwork)
            {
                // Sem PrintDocument para TCP: texto puro UTF-8 (a impressora de
                // rede interpreta; acentos dependem da codepage dela) + avanco.
                string plain = kind == "label" ? LabelLinesToText(labelLines) : text;
                var bytes = new List<byte>(Encoding.UTF8.GetBytes(plain.Replace("\r\n", "\n").Replace("\r", "\n")));
                bytes.AddRange(Encoding.ASCII.GetBytes("\n\n\n"));
                if (GetBool(payload, "cut", false))
                    bytes.AddRange(new byte[] { 0x1D, 0x56, 0x00 }); // GS V 0: corte total
                byte[] data = bytes.ToArray();
                await SendNetworkAsync(target, data, copies);
                result.Mode = kind + "-text-tcp-utf8";
                result.Bytes = (long)data.Length * copies;
                return result;
            }

            if (kind == "label")
                PrintLabelWindows(jobId, payload, target.PrinterName, labelLines, copies);
            else
                PrintTextWindows(jobId, payload, target.PrinterName, text, copies);
            result.Mode = kind + "-gdi-spooler";
            return result;
        }

        private static string JoinNote(string existing, string extra)
        {
            return string.IsNullOrEmpty(existing) ? extra : existing + "; " + extra;
        }

        // ------------------------------------------------------------------
        // Alvo: Windows (spooler/driver) ou rede (TCP direto)
        // ------------------------------------------------------------------

        private static TargetInfo ResolveTarget(JObject payload)
        {
            JObject target = payload["target"] as JObject;
            string type = target != null ? GetString(target, "type")
                : payload["target"] != null && payload["target"].Type == JTokenType.String
                    ? (string)payload["target"]
                    : null;
            string host = target != null ? GetString(target, "host") : GetString(payload, "host");
            int port = target != null
                ? GetInt(target, "port", DefaultNetworkPort)
                : GetInt(payload, "port", DefaultNetworkPort);
            string printerName = GetString(payload, "printerName") ??
                                 (target != null ? GetString(target, "printerName") : null);

            string normalized = (type ?? "").Trim().ToLowerInvariant();
            bool network;
            string note = null;
            switch (normalized)
            {
                case "":
                    network = !string.IsNullOrWhiteSpace(host);
                    break;
                case "network":
                case "tcp":
                case "ethernet":
                case "wifi":
                    network = true;
                    break;
                case "windows":
                case "spooler":
                case "local":
                    network = false;
                    break;
                case "usb":
                case "bluetooth":
                    // Sem acesso direto: so funciona se houver driver Windows
                    // instalado expondo a impressora no spooler.
                    network = false;
                    note = normalized + " via driver Windows instalado (spooler), sem acesso direto";
                    break;
                default:
                    throw new ArgumentException("target.type nao suportado: '" + type + "' (windows|network).");
            }

            if (network)
            {
                ValidateHost(host);
                if (port < 1 || port > 65535)
                    throw new ArgumentException("target.port invalida: " + port);
                return new TargetInfo
                {
                    IsNetwork = true,
                    Host = host.Trim(),
                    Port = port,
                    Description = "network:" + host.Trim() + ":" + port,
                    Note = note
                };
            }

            string canonical = ResolvePrinterName(printerName);
            return new TargetInfo
            {
                IsNetwork = false,
                PrinterName = canonical,
                Description = "windows:" + canonical,
                Note = note
            };
        }

        private static void ValidateHost(string host)
        {
            if (string.IsNullOrWhiteSpace(host))
                throw new ArgumentException("target network sem 'host'.");
            host = host.Trim();
            if (host.Length > 253 || host.IndexOf("://", StringComparison.Ordinal) >= 0)
                throw new ArgumentException("target.host invalido: '" + host + "'.");
            foreach (char c in host)
            {
                if (char.IsWhiteSpace(c) || char.IsControl(c) || c == '/' || c == '\\' || c == '@')
                    throw new ArgumentException("target.host invalido: '" + host + "'.");
            }
        }

        /// <summary>Valida contra as instaladas; vazio = padrao. Retorna o nome canonico.</summary>
        private static string ResolvePrinterName(string printerName)
        {
            if (!string.IsNullOrWhiteSpace(printerName))
            {
                printerName = printerName.Trim();
                if (printerName.Length > 256)
                    throw new ArgumentException("printerName longo demais.");
                foreach (char c in printerName)
                    if (char.IsControl(c))
                        throw new ArgumentException("printerName com caracteres de controle.");
                foreach (string installed in PrinterSettings.InstalledPrinters)
                    if (string.Equals(installed, printerName, StringComparison.OrdinalIgnoreCase))
                        return installed;
                throw new ArgumentException("Impressora nao instalada neste Windows: '" + printerName +
                    "'. Veja a lista no WINDOWS_HELLO.");
            }

            var settings = new PrinterSettings();
            if (settings.IsValid && !string.IsNullOrWhiteSpace(settings.PrinterName))
                return settings.PrinterName;
            throw new ArgumentException("Nenhuma impressora padrao configurada neste Windows; informe printerName.");
        }

        // ------------------------------------------------------------------
        // Conteudo: escpos / drawer / texto / html
        // ------------------------------------------------------------------

        private static byte[] DecodeBase64(string base64, string field)
        {
            if (base64.Length > (MaxRawBytes / 3 + 1) * 4 + 1024)
                throw new ArgumentException(field + " excede o limite de " + (MaxRawBytes / (1024 * 1024)) + " MB.");
            byte[] bytes;
            try
            {
                bytes = Convert.FromBase64String(base64);
            }
            catch (FormatException)
            {
                throw new ArgumentException(field + " nao e base64 valido.");
            }
            if (bytes.Length == 0)
                throw new ArgumentException(field + " vazio.");
            if (bytes.Length > MaxRawBytes)
                throw new ArgumentException(field + " excede o limite de " + (MaxRawBytes / (1024 * 1024)) + " MB.");
            return bytes;
        }

        private static byte[] GetEscPosBytes(JObject payload)
        {
            string base64 = GetString(payload, "dataBase64");
            if (!string.IsNullOrWhiteSpace(base64))
                return DecodeBase64(base64.Trim(), "dataBase64");
            string text = GetString(payload, "text");
            if (!string.IsNullOrEmpty(text))
            {
                // Conveniencia: texto puro UTF-8 sem comandos ESC/POS.
                if (text.Length > MaxTextChars)
                    throw new ArgumentException("text excede o limite de caracteres.");
                return Encoding.UTF8.GetBytes(text);
            }
            throw new ArgumentException("kind=escpos exige dataBase64 (bytes ESC/POS) ou text.");
        }

        private static byte[] GetDrawerBytes(JObject payload)
        {
            string base64 = GetString(payload, "dataBase64");
            if (!string.IsNullOrWhiteSpace(base64))
                return DecodeBase64(base64.Trim(), "dataBase64");

            int pin = GetInt(payload, "pin", 0);
            if (pin != 0 && pin != 1)
                throw new ArgumentException("drawer pin deve ser 0 ou 1: " + pin);
            int pulseMs = GetInt(payload, "pulseMs", 50);
            int offMs = GetInt(payload, "offMs", 500);
            if (pulseMs < 10 || pulseMs > 500 || offMs < 10 || offMs > 510)
                throw new ArgumentException("drawer pulseMs/offMs fora da faixa (10..500 / 10..510 ms).");
            // ESC p m t1 t2 (t em unidades de 2 ms)
            return new byte[] { 0x1B, 0x70, (byte)pin, (byte)(pulseMs / 2), (byte)(offMs / 2) };
        }

        private static string GetTextContent(JObject payload, bool allowMissing = false)
        {
            string text = GetString(payload, "text");
            if (text == null)
            {
                string base64 = GetString(payload, "dataBase64");
                if (!string.IsNullOrWhiteSpace(base64))
                {
                    try
                    {
                        text = new UTF8Encoding(false, true).GetString(DecodeBase64(base64.Trim(), "dataBase64"));
                    }
                    catch (DecoderFallbackException)
                    {
                        throw new ArgumentException("dataBase64 nao e texto UTF-8 valido.");
                    }
                }
            }
            if (string.IsNullOrEmpty(text))
            {
                if (allowMissing)
                    return null;
                throw new ArgumentException("Conteudo de texto vazio (campo 'text' ou 'dataBase64').");
            }
            if (text.Length > MaxTextChars)
                throw new ArgumentException("text excede o limite de " + MaxTextChars + " caracteres.");
            return text;
        }

        private static readonly Regex ScriptStyleRegex = new Regex(
            "<(script|style)[^>]*>.*?</\\1>", RegexOptions.IgnoreCase | RegexOptions.Singleline);
        private static readonly Regex BreakRegex = new Regex(
            "<br\\s*/?>|</(p|div|tr|li|h[1-6]|table|section|article)>",
            RegexOptions.IgnoreCase);
        private static readonly Regex CellRegex = new Regex("</t[dh]>", RegexOptions.IgnoreCase);
        private static readonly Regex ListItemRegex = new Regex("<li[^>]*>", RegexOptions.IgnoreCase);
        private static readonly Regex TagRegex = new Regex("<[^>]+>");
        private static readonly Regex BlankLinesRegex = new Regex("\n{3,}");

        /// <summary>Extracao simples de texto do HTML. Nao e renderizacao.</summary>
        private static string HtmlToText(string html)
        {
            string text = ScriptStyleRegex.Replace(html, " ");
            text = ListItemRegex.Replace(text, "\n- ");
            text = CellRegex.Replace(text, " | ");
            text = BreakRegex.Replace(text, "\n");
            text = TagRegex.Replace(text, "");
            text = WebUtility.HtmlDecode(text);
            text = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace('\u00A0', ' ');
            var lines = new List<string>();
            foreach (string line in text.Split('\n'))
                lines.Add(line.Trim());
            text = BlankLinesRegex.Replace(string.Join("\n", lines.ToArray()), "\n\n");
            return text.Trim();
        }

        // ------------------------------------------------------------------
        // Etiqueta: linhas (generico + campos legados do PRINT_LABEL)
        // ------------------------------------------------------------------

        private class LabelLine
        {
            public string Text;
            public bool Bold;
            public bool Center;
            public bool Monospace;
            public float SizeFactor = 1.0f;
        }

        private static bool HasBarcode(JObject payload)
        {
            return !string.IsNullOrWhiteSpace(GetBarcode(payload));
        }

        private static string GetBarcode(JObject payload)
        {
            string barcode = GetString(payload, "barcode") ?? GetString(payload, "barcodeText") ??
                             GetString(payload, "ean") ?? GetString(payload, "gtin") ??
                             GetString(payload, "codigoBarras") ?? GetString(payload, "code");
            if (barcode == null)
                return null;
            barcode = barcode.Trim();
            if (barcode.Length > 64)
                throw new ArgumentException("barcode longo demais (max. 64 caracteres).");
            foreach (char c in barcode)
                if (char.IsControl(c))
                    throw new ArgumentException("barcode com caracteres de controle.");
            return barcode;
        }

        private static List<LabelLine> BuildLabelLines(JObject payload)
        {
            var lines = new List<LabelLine>();

            string title = GetString(payload, "title") ?? GetString(payload, "produto") ??
                           GetString(payload, "name");
            if (!string.IsNullOrWhiteSpace(title))
                lines.Add(new LabelLine { Text = title.Trim(), Bold = true, SizeFactor = 1.4f });

            string subtitle = GetString(payload, "subtitle");
            if (!string.IsNullOrWhiteSpace(subtitle))
                lines.Add(new LabelLine { Text = subtitle.Trim(), SizeFactor = 0.9f });

            // Linhas livres: strings ou { text | label+value, bold, center, size }
            JArray items = payload["lines"] as JArray;
            if (items != null)
            {
                foreach (JToken item in items)
                {
                    if (item.Type == JTokenType.String)
                    {
                        string value = ((string)item).Trim();
                        if (value.Length > 0)
                            lines.Add(new LabelLine { Text = value });
                    }
                    else if (item is JObject)
                    {
                        var obj = (JObject)item;
                        string value = GetString(obj, "text");
                        if (value == null)
                        {
                            string label = GetString(obj, "label");
                            string val = GetString(obj, "value");
                            value = label != null && val != null ? label + ": " + val : (label ?? val);
                        }
                        if (!string.IsNullOrWhiteSpace(value))
                        {
                            lines.Add(new LabelLine
                            {
                                Text = value.Trim(),
                                Bold = GetBool(obj, "bold", false),
                                Center = GetBool(obj, "center", false),
                                SizeFactor = (float)Clamp(GetDouble(obj, "size", 1.0), 0.5, 2.0)
                            });
                        }
                    }
                    if (lines.Count > 100)
                        throw new ArgumentException("label com linhas demais (max. 100).");
                }
            }

            string freeText = GetString(payload, "text");
            if (!string.IsNullOrWhiteSpace(freeText))
            {
                foreach (string raw in freeText.Replace("\r\n", "\n").Replace("\r", "\n").Split('\n'))
                    if (raw.Trim().Length > 0)
                        lines.Add(new LabelLine { Text = raw.Trim() });
            }

            // Campos legados do PRINT_LABEL (so entram se presentes; o codigo
            // antigo quebrava se algum faltasse).
            string peso = GetString(payload, "peso");
            if (!string.IsNullOrWhiteSpace(peso))
                lines.Add(new LabelLine
                {
                    Text = "PESO LIQ: " + peso.Trim() +
                           (peso.IndexOf("kg", StringComparison.OrdinalIgnoreCase) >= 0 ? "" : " kg")
                });
            string precoKg = FormatMoney(payload["precoKg"]);
            if (precoKg != null)
                lines.Add(new LabelLine { Text = "PRECO/KG: " + precoKg });
            string total = FormatMoney(payload["total"] ?? payload["price"] ?? payload["preco"]);
            if (total != null)
                lines.Add(new LabelLine { Text = "TOTAL: " + total, Bold = true, SizeFactor = 1.2f });

            JObject nutricao = payload["nutricao"] as JObject;
            if (nutricao != null)
            {
                string energia = GetString(nutricao, "energia");
                string carbo = GetString(nutricao, "carbo");
                if (energia != null || carbo != null)
                {
                    lines.Add(new LabelLine { Text = "VALORES NUTRICIONAIS (PROPORCIONAL)", SizeFactor = 0.75f });
                    lines.Add(new LabelLine
                    {
                        Text = "Energia: " + (energia ?? "-") + "kcal | Carbo: " + (carbo ?? "-") + "g",
                        SizeFactor = 0.75f
                    });
                }
            }

            string footer = GetString(payload, "footer");
            if (!string.IsNullOrWhiteSpace(footer))
                lines.Add(new LabelLine { Text = footer.Trim(), Center = true, SizeFactor = 0.8f });

            string barcode = GetBarcode(payload);
            if (!string.IsNullOrWhiteSpace(barcode))
                lines.Add(new LabelLine
                {
                    Text = barcode,
                    Bold = true,
                    Center = true,
                    Monospace = true,
                    SizeFactor = 1.1f
                });

            foreach (LabelLine line in lines)
                if (line.Text.Length > 500)
                    line.Text = line.Text.Substring(0, 500);
            return lines;
        }

        private static string FormatMoney(JToken token)
        {
            if (token == null || token.Type == JTokenType.Null)
                return null;
            if (token.Type == JTokenType.Integer || token.Type == JTokenType.Float)
                return "R$ " + token.Value<double>().ToString("N2", PtBr);
            string value = token.ToString().Trim();
            if (value.Length == 0)
                return null;
            return value.IndexOf("R$", StringComparison.OrdinalIgnoreCase) >= 0 ? value : "R$ " + value;
        }

        private static string LabelLinesToText(List<LabelLine> lines)
        {
            var builder = new StringBuilder();
            foreach (LabelLine line in lines)
                builder.AppendLine(line.Text);
            return builder.ToString();
        }

        // ------------------------------------------------------------------
        // Rede: TCP direto (9100), com timeouts
        // ------------------------------------------------------------------

        private static async Task SendNetworkAsync(TargetInfo target, byte[] bytes, int copies)
        {
            using (var client = new TcpClient())
            {
                client.NoDelay = true;
                client.SendTimeout = NetworkSendTimeoutMs;
                client.ReceiveTimeout = NetworkSendTimeoutMs;

                Task connectTask = client.ConnectAsync(target.Host, target.Port);
                Task finished = await Task.WhenAny(connectTask, Task.Delay(NetworkConnectTimeoutMs));
                if (finished != connectTask)
                    throw new TimeoutException("Timeout conectando em " + target.Host + ":" + target.Port +
                        " (" + NetworkConnectTimeoutMs + " ms).");
                await connectTask; // propaga erro de conexao, se houve

                using (NetworkStream stream = client.GetStream())
                using (var cts = new CancellationTokenSource(NetworkSendTimeoutMs))
                {
                    for (int i = 0; i < copies; i++)
                        await stream.WriteAsync(bytes, 0, bytes.Length, cts.Token);
                    await stream.FlushAsync(cts.Token);
                }
            }
        }

        // ------------------------------------------------------------------
        // Windows RAW via spooler (winspool.drv)
        // ------------------------------------------------------------------

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct DocInfo1
        {
            [MarshalAs(UnmanagedType.LPWStr)] public string DocName;
            [MarshalAs(UnmanagedType.LPWStr)] public string OutputFile;
            [MarshalAs(UnmanagedType.LPWStr)] public string DataType;
        }

        [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool OpenPrinter(string printerName, out IntPtr printer, IntPtr defaults);

        [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int StartDocPrinter(IntPtr printer, int level, ref DocInfo1 docInfo);

        [DllImport("winspool.drv", SetLastError = true)]
        private static extern bool StartPagePrinter(IntPtr printer);

        [DllImport("winspool.drv", SetLastError = true)]
        private static extern bool WritePrinter(IntPtr printer, IntPtr buffer, int count, out int written);

        [DllImport("winspool.drv", SetLastError = true)]
        private static extern bool EndPagePrinter(IntPtr printer);

        [DllImport("winspool.drv", SetLastError = true)]
        private static extern bool EndDocPrinter(IntPtr printer);

        [DllImport("winspool.drv", SetLastError = true)]
        private static extern bool ClosePrinter(IntPtr printer);

        private static void PrintRawWindows(string printerName, byte[] bytes, int copies, string docName)
        {
            IntPtr printer;
            if (!OpenPrinter(printerName, out printer, IntPtr.Zero))
                throw new InvalidOperationException("OpenPrinter falhou para '" + printerName +
                    "' (Win32 " + Marshal.GetLastWin32Error() + ").");

            IntPtr buffer = Marshal.AllocHGlobal(bytes.Length);
            try
            {
                Marshal.Copy(bytes, 0, buffer, bytes.Length);
                var docInfo = new DocInfo1
                {
                    DocName = docName.Length > 120 ? docName.Substring(0, 120) : docName,
                    OutputFile = null,
                    DataType = "RAW"
                };
                if (StartDocPrinter(printer, 1, ref docInfo) == 0)
                    throw new InvalidOperationException("StartDocPrinter RAW recusado pelo driver de '" +
                        printerName + "' (Win32 " + Marshal.GetLastWin32Error() + ").");
                try
                {
                    if (!StartPagePrinter(printer))
                        throw new InvalidOperationException("StartPagePrinter falhou (Win32 " +
                            Marshal.GetLastWin32Error() + ").");
                    try
                    {
                        for (int copy = 0; copy < copies; copy++)
                        {
                            int offset = 0;
                            while (offset < bytes.Length)
                            {
                                int written;
                                if (!WritePrinter(printer, IntPtr.Add(buffer, offset),
                                        bytes.Length - offset, out written) || written <= 0)
                                    throw new InvalidOperationException("WritePrinter falhou (Win32 " +
                                        Marshal.GetLastWin32Error() + ").");
                                offset += written;
                            }
                        }
                    }
                    finally
                    {
                        EndPagePrinter(printer);
                    }
                }
                finally
                {
                    EndDocPrinter(printer);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
                ClosePrinter(printer);
            }
        }

        // ------------------------------------------------------------------
        // Windows GDI: texto e etiqueta com papel configuravel
        // ------------------------------------------------------------------

        private static PrintDocument CreatePrintDocument(string jobId, JObject payload, string printerName)
        {
            var document = new PrintDocument();
            document.DocumentName = "AuraPrinter " + jobId;
            document.PrintController = new StandardPrintController(); // sem dialogo
            document.PrinterSettings.PrinterName = printerName;
            if (!document.PrinterSettings.IsValid)
            {
                document.Dispose();
                throw new ArgumentException("Impressora invalida/indisponivel: '" + printerName + "'.");
            }

            JObject paper = payload["paper"] as JObject;
            double widthMm = 0, heightMm = 0;
            bool hasSize = false;
            bool landscape = false;
            if (paper != null)
            {
                string paperName = GetString(paper, "name");
                widthMm = GetDouble(paper, "widthMm", 0);
                heightMm = GetDouble(paper, "heightMm", 0);
                hasSize = widthMm > 0 && heightMm > 0;
                landscape = GetBool(paper, "landscape", false);
                if ((widthMm > 0) != (heightMm > 0))
                {
                    document.Dispose();
                    throw new ArgumentException("paper exige widthMm E heightMm juntos.");
                }
                if (hasSize && (widthMm < 10 || widthMm > 500 || heightMm < 10 || heightMm > 500))
                {
                    document.Dispose();
                    throw new ArgumentException("paper fora da faixa suportada (10..500 mm): " +
                        widthMm + "x" + heightMm + ".");
                }

                PaperSize matched = null;
                if (!string.IsNullOrWhiteSpace(paperName))
                {
                    foreach (PaperSize candidate in document.PrinterSettings.PaperSizes)
                    {
                        if (string.Equals(candidate.PaperName, paperName.Trim(),
                                StringComparison.OrdinalIgnoreCase))
                        {
                            matched = candidate;
                            break;
                        }
                    }
                }

                if (matched != null)
                {
                    document.DefaultPageSettings.PaperSize = matched;
                    document.DefaultPageSettings.Landscape = landscape;
                }
                else if (hasSize)
                {
                    // Papel customizado: o driver pode ajustar/recusar tamanhos
                    // fora da midia dele; nao ha como confirmar daqui.
                    double w = landscape ? heightMm : widthMm;
                    double h = landscape ? widthMm : heightMm;
                    string name = string.IsNullOrWhiteSpace(paperName) ? "AuraCustom" : paperName.Trim();
                    if (name.Length > 64)
                        name = name.Substring(0, 64);
                    document.DefaultPageSettings.PaperSize = new PaperSize(name,
                        (int)Math.Round(w * 100.0 / 25.4),
                        (int)Math.Round(h * 100.0 / 25.4));
                    document.DefaultPageSettings.Landscape = false; // dimensoes ja orientadas
                }
                else if (!string.IsNullOrWhiteSpace(paperName))
                {
                    document.Dispose();
                    throw new ArgumentException("Papel '" + paperName + "' nao existe na impressora '" +
                        printerName + "'; informe paper.widthMm/heightMm ou um nome do WINDOWS_HELLO.");
                }
                else if (landscape)
                {
                    document.DefaultPageSettings.Landscape = true;
                }
            }

            // Margem pequena em midia estreita (etiqueta/cupom), maior em folha.
            PaperSize defaultPaper = document.DefaultPageSettings.PaperSize;
            double effectiveWidthMm = hasSize
                ? widthMm
                : defaultPaper != null ? defaultPaper.Width * 25.4 / 100.0 : 210.0;
            double marginMm = effectiveWidthMm <= 100 ? 2.0 : 10.0;
            int margin = (int)Math.Round(marginMm * 100.0 / 25.4);
            document.DefaultPageSettings.Margins = new Margins(margin, margin, margin, margin);
            return document;
        }

        private static void PrintTextWindows(string jobId, JObject payload, string printerName,
            string text, int copies)
        {
            string fontName = GetString(payload, "fontName") ?? "Courier New";
            if (fontName.Length > 64)
                throw new ArgumentException("fontName longo demais.");
            double fontSize = GetDouble(payload, "fontSize", 10);
            if (fontSize < 6 || fontSize > 24)
                throw new ArgumentException("fontSize fora da faixa (6..24): " + fontSize);
            bool bold = GetBool(payload, "bold", false);
            string align = (GetString(payload, "align") ?? "left").Trim().ToLowerInvariant();
            StringAlignment alignment = align == "center" ? StringAlignment.Center
                : align == "right" ? StringAlignment.Far
                : StringAlignment.Near;

            using (PrintDocument document = CreatePrintDocument(jobId, payload, printerName))
            using (var font = new Font(fontName, (float)fontSize, bold ? FontStyle.Bold : FontStyle.Regular))
            using (var format = new StringFormat { Alignment = alignment })
            {
                List<string> wrapped = null;
                int index = 0;
                int page = 0;
                document.PrintPage += delegate(object sender, PrintPageEventArgs ev)
                {
                    if (++page > MaxTextPages)
                        throw new InvalidOperationException("Texto excede " + MaxTextPages + " paginas; job abortado.");
                    Rectangle bounds = ev.MarginBounds;
                    if (wrapped == null)
                        wrapped = WrapText(ev.Graphics, text, font, bounds.Width);
                    float lineHeight = font.GetHeight(ev.Graphics) * 1.15f;
                    float y = bounds.Top;
                    while (index < wrapped.Count && y + lineHeight <= bounds.Bottom)
                    {
                        ev.Graphics.DrawString(wrapped[index], font, Brushes.Black,
                            new RectangleF(bounds.Left, y, bounds.Width, lineHeight), format);
                        index++;
                        y += lineHeight;
                    }
                    ev.HasMorePages = index < wrapped.Count;
                };

                for (int copy = 0; copy < copies; copy++)
                {
                    index = 0;
                    page = 0;
                    document.Print();
                }
            }
        }

        private static List<string> WrapText(Graphics graphics, string text, Font font, float maxWidth)
        {
            var lines = new List<string>();
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\t", "    ");
            foreach (string paragraph in normalized.Split('\n'))
            {
                if (paragraph.Length == 0)
                {
                    lines.Add(string.Empty);
                    continue;
                }
                // Pedaços limitados evitam custo quadratico em linha gigante.
                for (int start = 0; start < paragraph.Length; start += 500)
                {
                    string chunk = paragraph.Substring(start, Math.Min(500, paragraph.Length - start));
                    string current = string.Empty;
                    foreach (string word in chunk.Split(' '))
                    {
                        string candidate = current.Length == 0 ? word : current + " " + word;
                        if (graphics.MeasureString(candidate, font).Width <= maxWidth)
                        {
                            current = candidate;
                        }
                        else
                        {
                            if (current.Length > 0)
                                lines.Add(current);
                            // Palavra sozinha maior que a largura: quebra por caractere.
                            current = HardSplit(graphics, word, font, maxWidth, lines);
                        }
                    }
                    lines.Add(current);
                }
            }
            return lines;
        }

        /// <summary>Quebra uma palavra longa demais; devolve o resto (ultima linha parcial).</summary>
        private static string HardSplit(Graphics graphics, string word, Font font,
            float maxWidth, List<string> lines)
        {
            string rest = word;
            while (rest.Length > 1 && graphics.MeasureString(rest, font).Width > maxWidth)
            {
                int cut = rest.Length - 1;
                while (cut > 1 &&
                       graphics.MeasureString(rest.Substring(0, cut), font).Width > maxWidth)
                    cut--;
                lines.Add(rest.Substring(0, cut));
                rest = rest.Substring(cut);
            }
            return rest;
        }

        private static void PrintLabelWindows(string jobId, JObject payload, string printerName,
            List<LabelLine> labelLines, int copies)
        {
            bool border = GetBool(payload, "border", false);
            var fonts = new Dictionary<string, Font>();
            try
            {
                using (PrintDocument document = CreatePrintDocument(jobId, payload, printerName))
                {
                    document.PrintPage += delegate(object sender, PrintPageEventArgs ev)
                    {
                        Rectangle bounds = ev.MarginBounds;
                        // Base ~10pt numa etiqueta de 40mm de altura, escalada
                        // pela midia real e reduzida ate caber numa pagina so.
                        double heightMm = ev.PageBounds.Height * 25.4 / 100.0;
                        float baseSize = (float)Clamp(10.0 * heightMm / 40.0, 7.0, 16.0);
                        float scale = 1.0f;
                        List<float> heights = null;
                        while (scale >= 0.5f)
                        {
                            heights = new List<float>();
                            float total = 0;
                            foreach (LabelLine line in labelLines)
                            {
                                Font font = GetLabelFont(fonts, line, baseSize * scale);
                                SizeF measured = ev.Graphics.MeasureString(line.Text, font, bounds.Width);
                                float height = Math.Max(measured.Height, font.GetHeight(ev.Graphics));
                                heights.Add(height);
                                total += height * 1.1f;
                            }
                            if (total <= bounds.Height)
                                break;
                            scale *= 0.9f;
                        }

                        if (border)
                            ev.Graphics.DrawRectangle(Pens.Black, ev.PageBounds.Left + 2,
                                ev.PageBounds.Top + 2, ev.PageBounds.Width - 4, ev.PageBounds.Height - 4);

                        float y = bounds.Top;
                        for (int i = 0; i < labelLines.Count; i++)
                        {
                            LabelLine line = labelLines[i];
                            Font font = GetLabelFont(fonts, line, baseSize * scale);
                            using (var format = new StringFormat
                            {
                                Alignment = line.Center ? StringAlignment.Center : StringAlignment.Near,
                                Trimming = StringTrimming.EllipsisCharacter
                            })
                            {
                                ev.Graphics.DrawString(line.Text, font, Brushes.Black,
                                    new RectangleF(bounds.Left, y, bounds.Width, heights[i]), format);
                            }
                            y += heights[i] * 1.1f;
                        }
                        ev.HasMorePages = false; // etiqueta = 1 pagina por copia
                    };

                    for (int copy = 0; copy < copies; copy++)
                        document.Print();
                }
            }
            finally
            {
                foreach (Font font in fonts.Values)
                    font.Dispose();
            }
        }

        private static Font GetLabelFont(Dictionary<string, Font> cache, LabelLine line, float baseSize)
        {
            float size = (float)Clamp(baseSize * line.SizeFactor, 5.0, 28.0);
            string family = line.Monospace ? "Courier New" : "Arial";
            string key = family + "|" + size.ToString("0.0", CultureInfo.InvariantCulture) + "|" + line.Bold;
            Font font;
            if (!cache.TryGetValue(key, out font))
            {
                font = new Font(family, size, line.Bold ? FontStyle.Bold : FontStyle.Regular);
                cache[key] = font;
            }
            return font;
        }

        // ------------------------------------------------------------------
        // Leitura tolerante de campos JSON (com erro claro em tipo invalido)
        // ------------------------------------------------------------------

        private static string GetString(JObject obj, string field)
        {
            JToken token = obj[field];
            if (token == null || token.Type == JTokenType.Null)
                return null;
            if (token.Type == JTokenType.String)
                return (string)token;
            if (token.Type == JTokenType.Integer || token.Type == JTokenType.Float ||
                token.Type == JTokenType.Boolean)
                return Convert.ToString(((JValue)token).Value, CultureInfo.InvariantCulture);
            return null; // objeto/array nao vira string silenciosamente
        }

        private static int GetInt(JObject obj, string field, int fallback)
        {
            JToken token = obj[field];
            if (token == null || token.Type == JTokenType.Null)
                return fallback;
            if (token.Type == JTokenType.Integer)
                return token.Value<int>();
            if (token.Type == JTokenType.Float)
            {
                double value = token.Value<double>();
                if (Math.Abs(value - Math.Round(value)) > 0.0001)
                    throw new ArgumentException("Campo '" + field + "' deve ser inteiro: " + value);
                return (int)Math.Round(value);
            }
            int parsed;
            if (token.Type == JTokenType.String &&
                int.TryParse(((string)token).Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed))
                return parsed;
            throw new ArgumentException("Campo '" + field + "' deve ser um numero inteiro.");
        }

        private static double GetDouble(JObject obj, string field, double fallback)
        {
            JToken token = obj[field];
            if (token == null || token.Type == JTokenType.Null)
                return fallback;
            if (token.Type == JTokenType.Integer || token.Type == JTokenType.Float)
                return token.Value<double>();
            if (token.Type == JTokenType.String)
            {
                string raw = ((string)token).Trim();
                if (raw.IndexOf(',') >= 0 && raw.IndexOf('.') < 0)
                    raw = raw.Replace(',', '.'); // "60,5" pt-BR
                double parsed;
                if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out parsed))
                    return parsed;
            }
            throw new ArgumentException("Campo '" + field + "' deve ser um numero.");
        }

        private static bool GetBool(JObject obj, string field, bool fallback)
        {
            JToken token = obj[field];
            if (token == null || token.Type == JTokenType.Null)
                return fallback;
            if (token.Type == JTokenType.Boolean)
                return token.Value<bool>();
            bool parsed;
            if (token.Type == JTokenType.String && bool.TryParse(((string)token).Trim(), out parsed))
                return parsed;
            throw new ArgumentException("Campo '" + field + "' deve ser booleano.");
        }

        private static double Clamp(double value, double min, double max)
        {
            return value < min ? min : value > max ? max : value;
        }
    }
}
