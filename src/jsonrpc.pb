; ---------------------------------------------------------------------------
; jsonrpc.pb - JSON-RPC 2.0 request parse + response/error builders.
;
; Protocol regressions live in test/protocol.mjs. ToolList / ToolDispatch are
; declared here and implemented in tools.pb to break the include cycle.
; ---------------------------------------------------------------------------
EnableExplicit

Declare ToolList(IdValue.i)
Declare ToolDispatch(IdValue.i, Params.i)
Declare.i JsonIdInteger(Token$, *number.Quad)

#PROTOCOL_VERSION$ = "2025-03-26"
#HTTP_PROTOCOL_VERSION$ = "2025-11-25"
Global gHttpMode.i = #False
Global gHttpAllowCompilerTools.i = #False
Global gHttpCapturedResponse.s = ""
#SERVER_NAME$      = "purebasic-mcp-pb"
#SERVER_VERSION$   = "0.4.0"   ; 0.4.0: Streamable HTTP transport (pbmcp http), project staging for pb_check/pb_run, preload default off on non-TS builds
#MAX_BATCH_ITEMS = 64

Global gBatchActive.i = #False
Global gBatchResponses$ = ""
Global gActiveRequestId$ = ""
Global gRequestCancelled.i
Global NewMap gNumericArgTokens.s()

Procedure.s RequestIdKey(Value.i)
  If JSONType(Value) = #PB_JSON_String : ProcedureReturn "s:" + GetJSONString(Value) : EndIf
  ProcedureReturn "n:" + Str(GetJSONInteger(Value))
EndProcedure

CompilerIf Not Defined(PBMCP_REVISION$, #PB_Constant)
  #PBMCP_REVISION$ = "unknown"
CompilerEndIf
CompilerIf Not Defined(PBMCP_SOURCE$, #PB_Constant)
  #PBMCP_SOURCE$ = "unknown"
CompilerEndIf

; Build scripts inject the revision; direct/compiler-only builds stay usable.
Procedure.s ServerVersionFull()
  ProcedureReturn #SERVER_VERSION$ + " (build " + FormatDate("%yyyy-%mm-%dd", #PB_Compiler_Date) + "; revision " + #PBMCP_REVISION$ + ")"
EndProcedure
; NO global output cap: truncation happens inside the formatters (docs
; search 8000 / command 14000 / check 8000 / run caps) - a global cap here
; would clip long pb_run results that fit under their per-tool caps.

; ---------------------------------------------------------------------------
; response builders
; ---------------------------------------------------------------------------
Procedure CopyId(IdValue.i, Root.i)
  Protected m.i = AddJSONMember(Root, "id")
  Select JSONType(IdValue)
    Case #PB_JSON_Number
      SetJSONInteger(m, GetJSONInteger(IdValue))
    Case #PB_JSON_String
      SetJSONString(m, GetJSONString(IdValue))
    Default
      SetJSONNull(m)
  EndSelect
EndProcedure

; Response doc with jsonrpc + id (if any) + empty "result" object.
; Reach the result via GetJSONMember(JSONValue(json), "result").
Procedure.i BeginResponse(IdValue.i)
  Protected json.i = CreateJSON(#PB_Any)
  If json = 0 : End 1 : EndIf   ; OOM: no response can be built
  Protected root.i = JSONValue(json)
  SetJSONObject(root)
  SetJSONString(AddJSONMember(root, "jsonrpc"), "2.0")
  If IdValue
    CopyId(IdValue, root)
  EndIf
  Protected res.i = AddJSONMember(root, "result")
  SetJSONObject(res)
  ProcedureReturn json
EndProcedure

Procedure.s ActiveProtocolVersion()
  If gHttpMode : ProcedureReturn #HTTP_PROTOCOL_VERSION$ : EndIf
  ProcedureReturn #PROTOCOL_VERSION$
EndProcedure

Procedure FinishResponse(json.i)
  Protected response$ = ComposeJSON(json)
  If gHttpMode
    gHttpCapturedResponse = response$
  ElseIf gBatchActive
    If gBatchResponses$ <> "" : gBatchResponses$ + "," : EndIf
    gBatchResponses$ + response$
  Else
    WriteLine(response$)
  EndIf
  FreeJSON(json)
EndProcedure

Procedure SendError(IdValue.i, Code.i, Message$)
  Protected json.i = CreateJSON(#PB_Any)
  If json = 0 : End 1 : EndIf   ; OOM: no error response can be built
  Protected root.i = JSONValue(json)
  SetJSONObject(root)
  SetJSONString(AddJSONMember(root, "jsonrpc"), "2.0")
  If IdValue
    CopyId(IdValue, root)
  Else
    SetJSONNull(AddJSONMember(root, "id"))
  EndIf
  Protected err.i = AddJSONMember(root, "error")
  SetJSONObject(err)
  SetJSONInteger(AddJSONMember(err, "code"), Code)
  SetJSONString(AddJSONMember(err, "message"), Message$)
  FinishResponse(json)
EndProcedure

; tools/call result with a single text content item
Procedure SendTextResult(IdValue.i, Text$, IsError.i)
  If gRequestCancelled And RequestIdKey(IdValue) = gActiveRequestId$ : ProcedureReturn : EndIf
  Protected json.i = BeginResponse(IdValue)
  Protected result.i = GetJSONMember(JSONValue(json), "result")
  Protected content.i = AddJSONMember(result, "content")
  SetJSONArray(content)
  Protected item.i = AddJSONElement(content)
  SetJSONObject(item)
  SetJSONString(AddJSONMember(item, "type"), "text")
  SetJSONString(AddJSONMember(item, "text"), Text$)
  SetJSONBoolean(AddJSONMember(result, "isError"), IsError)
  FinishResponse(json)
EndProcedure


; invalid_type wording for "Expected X, received Y": JSON type -> name
Procedure.s JsonTypeName(Value.i)
  Select JSONType(Value)
    Case #PB_JSON_String  : ProcedureReturn "string"
    Case #PB_JSON_Number  : ProcedureReturn "number"
    Case #PB_JSON_Boolean : ProcedureReturn "boolean"
    Case #PB_JSON_Null    : ProcedureReturn "null"
    Case #PB_JSON_Array   : ProcedureReturn "array"
  EndSelect
  ProcedureReturn "object"
EndProcedure

; ---------------------------------------------------------------------------
; argument validators (single-sourced here: jsonrpc.pb is included before
; every user — tools.pb, tool_check.pb, tool_run.pb)
; ---------------------------------------------------------------------------

; Required/optional string prop.
; Returns "" when valid and fills *out\s; else the issue text. Optional
; (= Required #False): absent is VALID and yields "" - a bare "Required at
; <key>" for the optional 'library' was wrong (found while
; writing the harness; only truly required props report Required).
Procedure.s ValidateStrArg(Args.i, Key$, MaxLen.i, Required.i, *out.String)
  Protected m.i = 0
  If Args : m = GetJSONMember(Args, Key$) : EndIf
  If m = 0
    If Required : ProcedureReturn "Required at " + Key$ : EndIf
    *out\s = ""
    ProcedureReturn ""
  ElseIf JSONType(m) <> #PB_JSON_String
    ProcedureReturn "Expected string, received " + JsonTypeName(m) + " at " + Key$
  ElseIf GetJSONString(m) = ""
    ProcedureReturn "String must contain at least 1 character(s) at " + Key$
  ElseIf MaxLen > 0 And Len(GetJSONString(m)) > MaxLen
    ProcedureReturn "String must contain at most " + Str(MaxLen) + " character(s) at " + Key$
  EndIf
  *out\s = GetJSONString(m)
  ProcedureReturn ""
EndProcedure

; Optional integer prop in [MinV, MaxV] (absent = default). "" = valid.
; The caller presets *outVal\i with the default - absent leaves it untouched.
Procedure.s ValidateIntArg(Args.i, Key$, MinV.i, MaxV.i, *outVal.Integer)
  If Args = 0 : ProcedureReturn "" : EndIf
  Protected m.i = GetJSONMember(Args, Key$)
  If m = 0 : ProcedureReturn "" : EndIf
  If JSONType(m) <> #PB_JSON_Number
    ProcedureReturn "Expected number, received " + JsonTypeName(m) + " at " + Key$
  EndIf
  Protected number.q
  If Not JsonIdInteger(gNumericArgTokens(Key$), @number)
    ProcedureReturn "Expected integer, received " + gNumericArgTokens(Key$) + " at " + Key$
  EndIf
  Protected v.i = number
  If v < MinV
    ProcedureReturn "Number must be greater than or equal to " + Str(MinV) + " at " + Key$
  EndIf
  If v > MaxV
    ProcedureReturn "Number must be less than or equal to " + Str(MaxV) + " at " + Key$
  EndIf
  *outVal\i = v
  ProcedureReturn ""
EndProcedure

; Invalid tool arguments are protocol errors; execution failures use isError.
Procedure SendInvalidParams(IdValue.i, Tool$, Issues$)
  If gRequestCancelled And RequestIdKey(IdValue) = gActiveRequestId$ : ProcedureReturn : EndIf
  SendError(IdValue, -32602, "Invalid arguments for tool " + Tool$ + ": " + Issues$)
EndProcedure

; ---------------------------------------------------------------------------
; request dispatch
; ---------------------------------------------------------------------------
#MAX_JSON_DEPTH = 128

; Guard the native parser and retain integer tokens before floating-point rounding.
Procedure.s JsonPreflight(Text$, Map NumericIds.s(), *integerOverflow.Integer)
  If JsonHasNul(Text$) : ProcedureReturn "NUL characters are not supported in JSON strings" : EndIf
  Protected i.i = 1, length.i = Len(Text$), c.i, start.i, real.i, limit$
  Protected depth.i, requestDepth.i, request.i, idStart.i, key$, keyPos.i
  Protected paramsStart.i, paramsDepth.i, cancelStart.i, keyJson.i, code.i, low.i
  Protected errorStart.i, errorDepth.i, codeStart.i
  Protected argsStart.i, argsDepth.i, argStart.i, argKey$
  *integerOverflow\i = #False
  While i <= length
    c = PeekU(@Text$ + (i - 1) * SizeOf(Character))
    If c = 34
      start = i
      i + 1
      While i <= length
        c = PeekU(@Text$ + (i - 1) * SizeOf(Character))
        i + 1
        If c = 92
          If Mid(Text$, i, 1) = "u"
            code = Val("$" + Mid(Text$, i + 1, 4))
            If code >= $D800 And code <= $DBFF
              low = Val("$" + Mid(Text$, i + 7, 4))
              If Mid(Text$, i + 5, 2) <> "\u" Or low < $DC00 Or low > $DFFF
                ProcedureReturn "Unpaired Unicode surrogate in JSON string"
              EndIf
              i + 6
            ElseIf code >= $DC00 And code <= $DFFF
              ProcedureReturn "Unpaired Unicode surrogate in JSON string"
            EndIf
          EndIf
          i + 1
        ElseIf c = 34
          Break
        EndIf
      Wend
      If depth = requestDepth Or (paramsDepth > 0 And depth = paramsDepth) Or (errorDepth > 0 And depth = errorDepth) Or (argsDepth > 0 And depth = argsDepth)
        key$ = Mid(Text$, start + 1, i - start - 2)
        If FindString(key$, "\")
          keyJson = ParseJSON(#PB_Any, Mid(Text$, start, i - start))
          If keyJson
            key$ = GetJSONString(JSONValue(keyJson))
            FreeJSON(keyJson)
          EndIf
        EndIf
        If (depth = requestDepth And (key$ = "id" Or key$ = "params" Or key$ = "error")) Or (depth = paramsDepth And (key$ = "requestId" Or key$ = "arguments")) Or (depth = errorDepth And key$ = "code") Or (depth = argsDepth And (key$ = "limit" Or key$ = "timeoutMs"))
          keyPos = i
          While keyPos <= length And FindString(" " + Chr(9) + Chr(10) + Chr(13), Mid(Text$, keyPos, 1))
            keyPos + 1
          Wend
          If Mid(Text$, keyPos, 1) = ":"
            keyPos + 1
            While keyPos <= length And FindString(" " + Chr(9) + Chr(10) + Chr(13), Mid(Text$, keyPos, 1))
              keyPos + 1
            Wend
            If depth = requestDepth And key$ = "id"
              idStart = keyPos
              DeleteMapElement(NumericIds(), Str(request))
            ElseIf depth = requestDepth And key$ = "params"
              paramsStart = keyPos : paramsDepth = 0 : cancelStart = 0
              DeleteMapElement(NumericIds(), "cancel" + Str(request))
              argsStart = 0 : argsDepth = 0 : argStart = 0
              DeleteMapElement(NumericIds(), "limit" + Str(request))
              DeleteMapElement(NumericIds(), "timeoutMs" + Str(request))
            ElseIf depth = requestDepth And key$ = "error"
              errorStart = keyPos : errorDepth = 0 : codeStart = 0
              DeleteMapElement(NumericIds(), "errorCode" + Str(request))
            ElseIf depth = errorDepth And key$ = "code"
              codeStart = keyPos
              DeleteMapElement(NumericIds(), "errorCode" + Str(request))
            ElseIf depth = paramsDepth And key$ = "arguments"
              argsStart = keyPos : argsDepth = 0 : argStart = 0
              DeleteMapElement(NumericIds(), "limit" + Str(request))
              DeleteMapElement(NumericIds(), "timeoutMs" + Str(request))
            ElseIf depth = argsDepth
              argStart = keyPos : argKey$ = key$
              DeleteMapElement(NumericIds(), argKey$ + Str(request))
            Else
              cancelStart = keyPos
              DeleteMapElement(NumericIds(), "cancel" + Str(request))
            EndIf
          EndIf
        EndIf
      EndIf
    ElseIf c = 45 Or (c >= 48 And c <= 57)
      start = i
      limit$ = "9223372036854775807"
      If c = 45 : start + 1 : limit$ = "9223372036854775808" : EndIf
      real = #False
      i + 1
      While i <= length
        c = PeekU(@Text$ + (i - 1) * SizeOf(Character))
        If (c < 48 Or c > 57) And c <> 43 And c <> 45 And c <> 46 And c <> 69 And c <> 101 : Break : EndIf
        If c = 46 Or c = 69 Or c = 101 : real = #True : EndIf
        i + 1
      Wend
      If Not real
        ; ParseJSON wraps oversized integer literals; report after syntax validation.
        If i - start > 19 Or (i - start = 19 And Mid(Text$, start, 19) > limit$)
          *integerOverflow\i = #True
        EndIf
      EndIf
      If idStart = start Or (idStart = start - 1 And limit$ = "9223372036854775808")
        NumericIds(Str(request)) = Mid(Text$, idStart, i - idStart)
      EndIf
      If cancelStart = start Or (cancelStart = start - 1 And limit$ = "9223372036854775808")
        NumericIds("cancel" + Str(request)) = Mid(Text$, cancelStart, i - cancelStart)
      EndIf
      If codeStart = start Or (codeStart = start - 1 And limit$ = "9223372036854775808")
        NumericIds("errorCode" + Str(request)) = Mid(Text$, codeStart, i - codeStart)
      EndIf
      If argStart = start Or (argStart = start - 1 And limit$ = "9223372036854775808")
        NumericIds(argKey$ + Str(request)) = Mid(Text$, argStart, i - argStart)
      EndIf
    Else
      If c = 123 Or c = 91
        If depth = 0 : requestDepth = 1 + Bool(c = 91) : EndIf
        depth + 1
        If i = paramsStart And c = 123 : paramsDepth = depth : EndIf
        If i = errorStart And c = 123 : errorDepth = depth : EndIf
        If i = argsStart And c = 123 : argsDepth = depth : EndIf
        If depth > #MAX_JSON_DEPTH : ProcedureReturn "JSON nesting exceeds " + Str(#MAX_JSON_DEPTH) + " levels" : EndIf
      ElseIf c = 125 Or c = 93
        If depth = paramsDepth : paramsDepth = 0 : EndIf
        If depth = errorDepth : errorDepth = 0 : EndIf
        If depth = argsDepth : argsDepth = 0 : EndIf
        depth - 1
      ElseIf c = 44 And depth = 1 And requestDepth = 2
        request + 1
      EndIf
      i + 1
    EndIf
  Wend
  ProcedureReturn ""
EndProcedure

; Parse a validated JSON number as an exact signed integer, including .0/e forms.
Procedure.i JsonIdInteger(Token$, *number.Quad)
  If Token$ = "" : ProcedureReturn #False : EndIf
  Protected negative.i = Bool(Left(Token$, 1) = "-"), exponent$, shift.i, pos.i, limit$ = "9223372036854775807"
  If negative : Token$ = Mid(Token$, 2) : limit$ = "9223372036854775808" : EndIf
  pos = FindString(LCase(Token$), "e")
  If pos
    exponent$ = Mid(Token$, pos + 1)
    Token$ = Left(Token$, pos - 1)
  EndIf
  pos = FindString(Token$, ".")
  If pos : shift = pos - Len(Token$) : Token$ = ReplaceString(Token$, ".", "") : EndIf
  Token$ = LTrim(Token$, "0")
  If Token$ = "" : *number\q = 0 : ProcedureReturn #True : EndIf
  Protected exponentNegative.i = Bool(Left(exponent$, 1) = "-")
  If Left(exponent$, 1) = "-" Or Left(exponent$, 1) = "+" : exponent$ = Mid(exponent$, 2) : EndIf
  exponent$ = LTrim(exponent$, "0")
  ; A nonzero value cannot cancel an exponent larger than the bounded frame.
  If Len(exponent$) > Len(Str(#MAX_FRAME_BYTES)) : ProcedureReturn #False : EndIf
  If exponentNegative : shift - Val(exponent$) : Else : shift + Val(exponent$) : EndIf
  If shift < 0
    If Len(Token$) + shift < 1 Or Len(RTrim(Token$, "0")) > Len(Token$) + shift : ProcedureReturn #False : EndIf
    Token$ = Left(Token$, Len(Token$) + shift)
  ElseIf shift > 0
    If Len(Token$) + shift > 19 : ProcedureReturn #False : EndIf
    Token$ + RSet("", shift, "0")
  EndIf
  If Len(Token$) > 19 Or (Len(Token$) = 19 And Token$ > limit$) : ProcedureReturn #False : EndIf
  If negative : Token$ = "-" + Token$ : EndIf
  *number\q = Val(Token$)
  ProcedureReturn #True
EndProcedure

Procedure HandleCancellation(Root.i, NumericId$)
  If JSONType(Root) <> #PB_JSON_Object : ProcedureReturn : EndIf
  If MemberStr(Root, "jsonrpc", "") <> "2.0" Or GetJSONMember(Root, "id") : ProcedureReturn : EndIf
  Protected params.i = GetJSONMember(Root, "params"), target.i, reason.i, number.q, key$
  If params = 0 Or JSONType(params) <> #PB_JSON_Object : ProcedureReturn : EndIf
  reason = GetJSONMember(params, "reason")
  If reason And JSONType(reason) <> #PB_JSON_String : ProcedureReturn : EndIf
  target = GetJSONMember(params, "requestId")
  If target = 0 : ProcedureReturn : EndIf
  If JSONType(target) = #PB_JSON_String
    key$ = RequestIdKey(target)
  ElseIf JSONType(target) = #PB_JSON_Number And JsonIdInteger(NumericId$, @number)
    key$ = "n:" + Str(number)
  Else
    ProcedureReturn
  EndIf
  If gActiveRequestId$ <> "" And key$ = gActiveRequestId$ : gRequestCancelled = #True : EndIf
EndProcedure

Procedure HandleRequest(Root.i, NumericId$, CancelId$ = "", Busy.i = #False, LimitToken$ = "", TimeoutToken$ = "")
  If JSONType(Root) <> #PB_JSON_Object
    SendError(0, -32600, "Invalid Request")
    ProcedureReturn
  EndIf
  Protected idM.i = GetJSONMember(Root, "id")
  If idM
    Select JSONType(idM)
      Case #PB_JSON_Number
        Protected idNumber.q
        If Not JsonIdInteger(NumericId$, @idNumber)
          SendError(0, -32600, "Invalid Request")
          ProcedureReturn
        EndIf
        SetJSONInteger(idM, idNumber)
      Case #PB_JSON_String
      Default
        SendError(0, -32600, "Invalid Request")
        ProcedureReturn
    EndSelect
  EndIf
  Protected methodM.i = GetJSONMember(Root, "method")
  If MemberStr(Root, "jsonrpc", "") <> "2.0" Or methodM = 0 Or JSONType(methodM) <> #PB_JSON_String
    SendError(idM, -32600, "Invalid Request")
    ProcedureReturn
  EndIf
  Protected method$ = GetJSONString(methodM)
  Protected isNotify.i = Bool(idM = 0)
  Protected params.i = GetJSONMember(Root, "params")
  If params And JSONType(params) <> #PB_JSON_Object
    If Not isNotify : SendError(idM, -32602, "params must be an object") : EndIf
    ProcedureReturn
  EndIf
  If Busy And method$ <> "ping" And method$ <> "notifications/cancelled"
    If Not isNotify : SendError(idM, -32000, "Server busy: deferred input limit reached; retry later") : EndIf
    ProcedureReturn
  EndIf
  Select method$
    Case "initialize"
      If Not isNotify
        ; Version negotiation (MCP spec MUST): answer with a version the
        ; server supports - echo the client's offer only when it matches the
        ; supported version, otherwise reply with #PROTOCOL_VERSION$.
        If params = 0
          SendError(idM, -32602, "Invalid params for initialize")
          ProcedureReturn
        EndIf
        Protected pvm.i = GetJSONMember(params, "protocolVersion")
        Protected initCaps.i = GetJSONMember(params, "capabilities")
        Protected clientInfo.i = GetJSONMember(params, "clientInfo")
        If pvm = 0 Or JSONType(pvm) <> #PB_JSON_String Or initCaps = 0 Or JSONType(initCaps) <> #PB_JSON_Object Or clientInfo = 0 Or JSONType(clientInfo) <> #PB_JSON_Object
          SendError(idM, -32602, "Invalid params for initialize")
          ProcedureReturn
        EndIf
        Protected clientName.i = GetJSONMember(clientInfo, "name")
        Protected clientVersion.i = GetJSONMember(clientInfo, "version")
        If clientName = 0 Or JSONType(clientName) <> #PB_JSON_String Or clientVersion = 0 Or JSONType(clientVersion) <> #PB_JSON_String
          SendError(idM, -32602, "Invalid params for initialize")
          ProcedureReturn
        EndIf
        Protected pv$ = ActiveProtocolVersion()
        If GetJSONString(pvm) = ActiveProtocolVersion()
          pv$ = GetJSONString(pvm)
        EndIf
        Protected resp.i = BeginResponse(idM)
        Protected result.i = GetJSONMember(JSONValue(resp), "result")
        SetJSONString(AddJSONMember(result, "protocolVersion"), pv$)
        Protected caps.i = AddJSONMember(result, "capabilities")
        SetJSONObject(caps)
        Protected capsTools.i = AddJSONMember(caps, "tools")
        SetJSONObject(capsTools)
        SetJSONBoolean(AddJSONMember(capsTools, "listChanged"), #False)   ; static tool list - tools/list_changed can never fire
        ; (AddJSONMember with an existing name returns the SAME member - a
        ; second SetJSONObject on it would RESET tools to {} and drop
        ; listChanged; found live in the smoke test.)
        Protected info.i = AddJSONMember(result, "serverInfo")
        SetJSONObject(info)
        SetJSONString(AddJSONMember(info, "name"), #SERVER_NAME$)
        SetJSONString(AddJSONMember(info, "version"), ServerVersionFull())
        Protected instructions$ = "Use pb_command directly for known command names and pb_docs_search to discover names. Reuse documentation already retrieved in this session. Verify each coherent edit batch with pb_check before delivery; use pb_run for bounded noninteractive console tests."
        If gHttpMode And Not gHttpAllowCompilerTools
          instructions$ = "Search the PureBasic documentation with pb_docs_search and pb_command. This HTTP server exposes documentation tools only; compiler and execution tools are unavailable."
        EndIf
        SetJSONString(AddJSONMember(result, "instructions"), instructions$)
        FinishResponse(resp)
      EndIf
    Case "tools/list"
      If Not isNotify : ToolList(idM) : EndIf
    Case "tools/call"
      If Not isNotify
        gActiveRequestId$ = RequestIdKey(idM) : gRequestCancelled = #False
        ; Control requests never replace the active tool's argument tokens.
        gNumericArgTokens("limit") = LimitToken$
        gNumericArgTokens("timeoutMs") = TimeoutToken$
        ToolDispatch(idM, params)
        gActiveRequestId$ = "" : gRequestCancelled = #False
      EndIf
    Case "notifications/cancelled"
      If isNotify
        HandleCancellation(Root, CancelId$)
      Else
        SendError(idM, -32601, "Method not found: " + method$)
      EndIf
    Case "ping"
      If Not isNotify
        Protected pong.i = BeginResponse(idM)
        FinishResponse(pong)
      EndIf
    Default
      ; notifications (initialized etc.) are silently ignored; unknown
      ; requests get JSON-RPC -32601
      If Not isNotify
        SendError(idM, -32601, "Method not found: " + method$)
      EndIf
  EndSelect
EndProcedure

Procedure HandleLine(Raw$, ControlOnly.i = #False)
  Protected line$ = RTrim(Trim(Raw$), Chr(13))
  If line$ = "" : ProcedureReturn : EndIf
  NewMap numericIds.s()
  Protected integerOverflow.i
  Protected preflight$ = JsonPreflight(line$, numericIds(), @integerOverflow)
  If preflight$ <> ""
    If ControlOnly
      If QueueInput(Raw$) : ProcedureReturn : EndIf
    EndIf
    SendError(0, -32600, preflight$)
    ProcedureReturn
  EndIf
  Protected json.i = ParseJSON(#PB_Any, line$)
  If json = 0
    If ControlOnly
      If QueueInput(Raw$) : ProcedureReturn : EndIf
    EndIf
    SendError(0, -32700, "Parse error")
    ProcedureReturn
  EndIf
  If integerOverflow
    FreeJSON(json)
    If ControlOnly
      If QueueInput(Raw$) : ProcedureReturn : EndIf
    EndIf
    SendError(0, -32600, "JSON integer is outside the signed 64-bit range")
    ProcedureReturn
  EndIf
  Protected root.i = JSONValue(json), i.i, busy.i, immediate.i, controlMethod$
  If JSONType(root) = #PB_JSON_Array And JSONArraySize(root) > #MAX_BATCH_ITEMS
    FreeJSON(json)
    SendError(0, -32600, "Batch exceeds " + Str(#MAX_BATCH_ITEMS) + " items")
    ProcedureReturn
  EndIf
  If ControlOnly
    If JSONType(root) = #PB_JSON_Object
      controlMethod$ = MemberStr(root, "method", "")
      immediate = Bool(controlMethod$ = "ping" Or controlMethod$ = "notifications/cancelled")
    ElseIf JSONType(root) = #PB_JSON_Array And JSONArraySize(root) > 0
      immediate = #True
      For i = 0 To JSONArraySize(root) - 1
        Protected entry.i = GetJSONElement(root, i)
        controlMethod$ = ""
        If JSONType(entry) = #PB_JSON_Object : controlMethod$ = MemberStr(entry, "method", "") : EndIf
        If controlMethod$ = "notifications/cancelled"
          HandleCancellation(entry, numericIds("cancel" + Str(i)))
        ElseIf controlMethod$ <> "ping"
          immediate = #False
        EndIf
      Next
    EndIf
    If Not immediate
      If QueueInput(Raw$) : FreeJSON(json) : ProcedureReturn : EndIf
      busy = #True
    EndIf
  EndIf
  If JSONType(root) = #PB_JSON_Array And JSONArraySize(root) > 0
    ; Control batches may arrive while an earlier batch is waiting on a tool.
    Protected previousBatch.i = gBatchActive, previousResponses$ = gBatchResponses$
    gBatchActive = #True
    gBatchResponses$ = ""
    For i = 0 To JSONArraySize(root) - 1
      HandleRequest(GetJSONElement(root, i), numericIds(Str(i)), numericIds("cancel" + Str(i)), busy, numericIds("limit" + Str(i)), numericIds("timeoutMs" + Str(i)))
    Next
    If gBatchResponses$ <> "" : WriteLine("[" + gBatchResponses$ + "]") : EndIf
    gBatchResponses$ = previousResponses$
    gBatchActive = previousBatch
  Else
    HandleRequest(root, numericIds("0"), numericIds("cancel0"), busy, numericIds("limit0"), numericIds("timeoutMs0"))
  EndIf
  FreeJSON(json)
EndProcedure

Procedure PollControlMessages()
  If Not gInputActive Or gActiveRequestId$ = "" : ProcedureReturn : EndIf
  Protected frame.InputFrameT, i.i, batch.i = gBatchActive
  ; Separate frames must never append their responses to an active batch.
  gBatchActive = #False
  For i = 1 To 4
    If ReadInputFrame(@frame, #False) <> 1 : Break : EndIf
    If frame\error <> ""
      If QueueInput("", frame\error) = #False : SendError(0, -32600, frame\error) : EndIf
    Else
      HandleLine(frame\text, #True)
    EndIf
  Next
  gBatchActive = batch
EndProcedure
