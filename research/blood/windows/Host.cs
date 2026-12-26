// Test-only WebView2 host. No web message can select another file.
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

class Host : Form {
    const string Entry = "https://tauri.localhost/index.html?offline=1&splash=0&local=1&noSaveBtn=0&plugins=0&gh=0&db=0&od=0&gapi=0&tr=0&openInSameWin=1&sync=none";
    readonly string file = Path.GetFullPath("sample.drawio");
    readonly WebView2 web = new WebView2 { Dock=DockStyle.Fill };
    byte[] baseline;
    string stage;
    int result=1;

    static void Log(string line) { File.AppendAllText("run.log",line + Environment.NewLine); }
    void Fail(Exception ex) { Log("FAIL " + ex.ToString()); Close(); }

    async void Receive(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
        try {
            if (e.Source != Entry) throw new Exception("Unexpected page");
            string msg=e.TryGetWebMessageAsString();
            if(msg=="read") {
                web.CoreWebView2.PostWebMessageAsString(Convert.ToBase64String(File.ReadAllBytes(file)));
            } else if(msg.StartsWith("write ")) {
                if(stage!="edit") throw new Exception("Read-only session");
                byte[] next=Convert.FromBase64String(msg.Substring(6));
                if(next.Length==0 || next.Length>65536 || !File.ReadAllBytes(file).SequenceEqual(baseline)) throw new Exception("Invalid save");
                File.WriteAllBytes("pending.drawio",next);
                File.Replace("pending.drawio",file,null);
                Log("committed bytes " + next.Length);
                web.CoreWebView2.PostWebMessageAsString("saved");
            } else if(msg=="done") {
                using(var output = File.Create(stage+".png")) {
                    await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,output);
                }
                Log("PASS "+stage);
                result=0;
                Close();
            } else if(msg.StartsWith("fail ")) {
                throw new Exception(msg);
            } else Log(msg);
        } catch(Exception ex) { Fail(ex); }
    }

    protected override async void OnShown(EventArgs args) {
        base.OnShown(args);
        try {
            var env=await CoreWebView2Environment.CreateAsync(null,Path.GetFullPath("profile"));
            await web.EnsureCoreWebView2Async(env);
            var c=web.CoreWebView2;
            Log(stage+" WebView2 "+c.Environment.BrowserVersionString);
            c.SetVirtualHostNameToFolderMapping("tauri.localhost",Path.GetFullPath("dist"),CoreWebView2HostResourceAccessKind.DenyCors);
            c.NavigationStarting+=(s,e)=>{if(e.Uri!=Entry) e.Cancel=true;};
            c.NewWindowRequested+=(s,e)=>{e.Handled=true;};
            c.WebMessageReceived+=Receive;
            string script=File.ReadAllText("probe.js").Replace("__BLOOD_WASM__",Convert.ToBase64String(File.ReadAllBytes("check.wasm")))
                .Replace("__STAGE__",stage).Replace("__BASELINE__",Convert.ToBase64String(baseline));
            await c.AddScriptToExecuteOnDocumentCreatedAsync(script);
            c.Navigate(Entry);
        } catch(Exception ex) { Fail(ex); }
    }

    [STAThread]
    static int Main(string[] args) {
        Directory.SetCurrentDirectory(AppDomain.CurrentDomain.BaseDirectory);
        Application.EnableVisualStyles();
        if(args.Length!=1 || (args[0]!="edit" && args[0]!="reopen")) return 2;
        using(var form=new Host()) {
            form.stage=args[0];
            form.baseline=File.ReadAllBytes(form.file);
            form.Text="Blood + WebView2 test";
            form.Width=1200; form.Height=800;
            form.Controls.Add(form.web);
            var timer=new Timer { Interval=25000 };
            timer.Tick+=(s,e)=>{timer.Stop();form.Fail(new TimeoutException());};
            timer.Start();
            Application.Run(form);
            return form.result;
        }
    }
}
