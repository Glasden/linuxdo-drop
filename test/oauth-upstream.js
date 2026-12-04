export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.origin === "https://credit.linux.do") {
      if (url.pathname === "/lpay/distribute" && request.method === "POST") {
        if (request.headers.get("Authorization") !== "Basic " + btoa("fixture-ldc-client:fixture-ldc-secret")) {
          return Response.json({ code: -1, msg: "invalid credentials" }, { status: 401 });
        }
        const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
        if (contentType !== "application/json") {
          return Response.json({ code: -1, msg: "expected application/json" }, { status: 400 });
        }
        const payload = await request.json();
        if (payload.username === "redirect-user") {
          return Response.redirect("https://credit.linux.do/epay/redirected", 307);
        }
        if (payload.username === "mismatch-user") {
          return Response.json({ error_msg: "username mismatch", data: null }, { status: 400 });
        }
        if (typeof payload.user_id !== "number" || !Number.isInteger(payload.user_id) ||
            typeof payload.username !== "string" || !payload.username ||
            typeof payload.amount !== "number" || payload.amount < 0.01 ||
            typeof payload.out_trade_no !== "string" || !payload.out_trade_no) {
          return Response.json({ code: -1, msg: "invalid distribute params" }, { status: 400 });
        }
        return Response.json({
          error_msg: "",
          data: {
            trade_no: "LDC_" + payload.out_trade_no,
            out_trade_no: payload.out_trade_no,
          },
        });
      }
      if (url.pathname === "/epay/redirected") {
        return Response.json({ code: 1, data: { trade_no: "SHOULD_NOT_FOLLOW", out_trade_no: "bad" } });
      }
      return new Response(null, { status: 404 });
    }

    if (url.origin !== "https://connect.linux.do") return new Response(null, { status: 404 });

    if (url.pathname === "/oauth2/token" && request.method === "POST") {
      if (request.headers.get("Authorization") !== "Basic " + btoa("fixture-client:fixture-client-key")) {
        return new Response(null, { status: 401 });
      }
      const form = await request.formData();
      if (form.get("code") === "fixture-redirect") {
        return Response.redirect("https://connect.linux.do/oauth2/redirected-token", 307);
      }
      if (form.get("grant_type") === "authorization_code" &&
          form.get("code") === "fixture-native" && /^[\w-]{43}$/.test(form.get("code_verifier") ?? "")) {
        return Response.json({ access_token: "fixture-native-access" });
      }
    }
    if (url.pathname === "/oauth2/redirected-token") {
      return Response.json({ access_token: "fixture-native-access" });
    }
    if (url.pathname === "/api/user" && request.headers.get("Authorization") === "Bearer fixture-native-access") {
      return Response.json({ id: 7, username: "native-user" });
    }
    return new Response(null, { status: 404 });
  },
};
