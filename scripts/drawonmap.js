/**
 * H5P.DrawOnMap 1.1
 *
 * Content is organized as a list of tasks. Each task has its own
 * instruction, a single object type (point/line/polygon) and one or more
 * model objects of that type. The learner draws the same number of shapes;
 * drawings are paired with the model objects greedily by best overlap
 * (points by distance, lines/polygons by rasterized Dice coefficient).
 * Implements the H5P question type contract on H5P.EventDispatcher.
 */
H5P.DrawOnMap = (function ($, EventDispatcher) {
  'use strict';

  var VB = 1000;        // SVG viewBox width
  var RASTER_W = 560;   // raster comparison canvas width

  // ---------------------------------------------------------------- helpers

  // Translate for the per-object label position: c(entre) + 8 compass points.
  function labelTransform(pos) {
    var g = '0.55em';
    switch (pos) {
      case 'n':  return 'translate(-50%,-100%) translateY(-' + g + ')';
      case 's':  return 'translate(-50%,0) translateY(' + g + ')';
      case 'e':  return 'translate(0,-50%) translateX(' + g + ')';
      case 'w':  return 'translate(-100%,-50%) translateX(-' + g + ')';
      case 'ne': return 'translate(0,-100%) translate(' + g + ',-' + g + ')';
      case 'nw': return 'translate(-100%,-100%) translate(-' + g + ',-' + g + ')';
      case 'se': return 'translate(0,0) translate(' + g + ',' + g + ')';
      case 'sw': return 'translate(-100%,0) translate(-' + g + ',' + g + ')';
      default:   return 'translate(-50%,-50%)';
    }
  }

  function extend(target, source) {
    for (var key in source) {
      if (!source.hasOwnProperty(key)) {
        continue;
      }
      if (typeof source[key] === 'object' && source[key] !== null &&
          !Array.isArray(source[key])) {
        if (typeof target[key] !== 'object' || target[key] === null ||
            Array.isArray(target[key])) {
          target[key] = {};
        }
        extend(target[key], source[key]);
      }
      else if (source[key] !== undefined) {
        target[key] = source[key];
      }
    }
    return target;
  }

  function decodeName(b64) {
    try {
      return decodeURIComponent(escape(atob(b64 || '')));
    }
    catch (e) {
      return b64 || '';
    }
  }

  // Object names may contain simple HTML (H<sub>2</sub>O, x<sup>2</sup>); SVG
  // <text> labels convert <sub>/<sup> to Unicode and drop any other tags.
  var SUB_MAP = { '0': '\u2080', '1': '\u2081', '2': '\u2082', '3': '\u2083', '4': '\u2084', '5': '\u2085',
    '6': '\u2086', '7': '\u2087', '8': '\u2088', '9': '\u2089', '+': '\u208A', '-': '\u208B', '=': '\u208C',
    '(': '\u208D', ')': '\u208E', 'a': '\u2090', 'e': '\u2091', 'o': '\u2092', 'x': '\u2093', 'h': '\u2095',
    'k': '\u2096', 'l': '\u2097', 'm': '\u2098', 'n': '\u2099', 'p': '\u209A', 's': '\u209B', 't': '\u209C' };
  var SUP_MAP = { '0': '\u2070', '1': '\u00B9', '2': '\u00B2', '3': '\u00B3', '4': '\u2074', '5': '\u2075',
    '6': '\u2076', '7': '\u2077', '8': '\u2078', '9': '\u2079', '+': '\u207A', '-': '\u207B', '=': '\u207C',
    '(': '\u207D', ')': '\u207E', 'n': '\u207F', 'i': '\u2071' };
  function stripTags(s) {
    var d = document.createElement('div');
    d.innerHTML = s || '';
    return d.textContent || '';
  }
  function mapChars(s, map) {
    return String(s).replace(/[\s\S]/g, function (c) {
      return map[c] || map[c.toLowerCase()] || c;
    });
  }
  function nameToSvgText(html) {
    if (!html) { return ''; }
    var s = String(html)
      .replace(/<sub>([\s\S]*?)<\/sub>/gi, function (m, inner) {
        return mapChars(stripTags(inner), SUB_MAP);
      })
      .replace(/<sup>([\s\S]*?)<\/sup>/gi, function (m, inner) {
        return mapChars(stripTags(inner), SUP_MAP);
      });
    return stripTags(s);
  }

  function parseShapes(str) {
    var shapes = [];
    (str || '').split('\n').forEach(function (line) {
      line = line.trim();
      if (!line) {
        return;
      }
      var parts = line.split('|');
      if (parts.length < 3) {
        return;
      }
      var points = parts[2].split(';').map(function (p) {
        return p.split(',').map(Number);
      }).filter(function (p) {
        return p.length === 2 && isFinite(p[0]) && isFinite(p[1]);
      });
      if (points.length === 0) {
        return;
      }
      var shape = { type: parts[0], name: decodeName(parts[1]), points: points };
      if (parts[3] !== undefined && parts[3] !== '') {
        if (/^[0-9.]+$/.test(parts[3])) {
          // Legacy format: a plain number is the point size.
          var size = parseFloat(parts[3]);
          if (isFinite(size)) {
            shape.size = Math.min(80, Math.max(4, size));
          }
        }
        else {
          // Style segment: comma-separated key:value pairs.
          parts[3].split(',').forEach(function (pair) {
            var kv = pair.split(':');
            if (kv.length !== 2) {
              return;
            }
            var v = kv[1];
            if (kv[0] === 'r' && isFinite(parseFloat(v))) {
              shape.size = Math.min(80, Math.max(4, parseFloat(v)));
            }
            else if (kv[0] === 'w' && isFinite(parseFloat(v))) {
              shape.width = Math.min(20, Math.max(0.5, parseFloat(v)));
            }
            else if (kv[0] === 'o' && isFinite(parseFloat(v))) {
              shape.opacity = Math.min(100, Math.max(0, parseFloat(v))) / 100;
            }
            else if (kv[0] === 'so' && isFinite(parseFloat(v))) {
              shape.strokeOpacity = Math.min(100, Math.max(0, parseFloat(v))) / 100;
            }
            else if (kv[0] === 'h') {
              shape.hidden = (v === '1' || v === 'true');
            }
            else if (kv[0] === 'nn') {
              shape.noName = (v === '1' || v === 'true');
            }
            else if (kv[0] === 'md') {
              shape.mandatory = !(v === '0' || v === 'false');
            }
            else if (kv[0] === 'lp') {
              shape.labelPos = v;
            }
            else if ((kv[0] === 's' || kv[0] === 'f') &&
                /^[0-9a-fA-F]{6}$/.test(v)) {
              shape[kv[0] === 's' ? 'stroke' : 'fill'] = '#' + v;
            }
          });
        }
      }
      shapes.push(shape);
    });
    return shapes;
  }

  function centroid(points) {
    var x = 0;
    var y = 0;
    points.forEach(function (p) {
      x += p[0];
      y += p[1];
    });
    return [x / points.length, y / points.length];
  }

  function distSqToSegment(p, a, b) {
    var dx = b[0] - a[0];
    var dy = b[1] - a[1];
    var len2 = dx * dx + dy * dy;
    if (len2 === 0) {
      return (p[0] - a[0]) * (p[0] - a[0]) + (p[1] - a[1]) * (p[1] - a[1]);
    }
    var t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    var qx = a[0] + t * dx;
    var qy = a[1] + t * dy;
    return (p[0] - qx) * (p[0] - qx) + (p[1] - qy) * (p[1] - qy);
  }

  function nearestSegment(points, p, closed) {
    var best = Infinity;
    var bestIndex = points.length;
    var n = points.length;
    var last = closed ? n : n - 1;
    for (var i = 0; i < last; i++) {
      var d = distSqToSegment(p, points[i], points[(i + 1) % n]);
      if (d < best) {
        best = d;
        bestIndex = i + 1;
      }
    }
    return { index: bestIndex, distSq: best };
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) {
      el.setAttribute(k, attrs[k]);
    }
    return el;
  }

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var XHTML_NS = 'http://www.w3.org/1999/xhtml';

  // Map label as HTML inside <foreignObject>, so names may contain HTML and
  // LaTeX (\(x^3\)) and render via H5P.MathDisplay/MathJax like instructions.
  function htmlLabelEl(cx, cy, name, cls, above) {
    var W = 460, H = 60;
    var fo = document.createElementNS(SVG_NS, 'foreignObject');
    fo.setAttribute('x', cx - W / 2);
    fo.setAttribute('y', (above ? cy - 14 : cy) - H / 2);
    fo.setAttribute('width', W);
    fo.setAttribute('height', H);
    fo.setAttribute('class', cls + '-wrap');
    fo.style.overflow = 'visible';
    fo.style.pointerEvents = 'none';
    var div = document.createElementNS(XHTML_NS, 'div');
    div.setAttribute('class', cls);
    div.innerHTML = name || '';
    fo.appendChild(div);
    return fo;
  }

  /** Apply the author's custom style to a rendered SVG element. */
  function applyStyle(el, shape) {
    if (!shape) {
      return;
    }
    var css = '';
    if (shape.stroke) {
      css += 'stroke:' + shape.stroke + ';';
    }
    if (shape.strokeOpacity !== undefined) {
      css += 'stroke-opacity:' + shape.strokeOpacity + ';';
    }
    if (shape.width && shape.type === 'line') {
      css += 'stroke-width:' + shape.width + ';';
    }
    if (shape.type !== 'line') {
      if (shape.fill) {
        css += 'fill:' + shape.fill + ';';
      }
      if (shape.opacity !== undefined) {
        css += 'fill-opacity:' + shape.opacity + ';';
      }
      else if (shape.type === 'polygon' && shape.fill) {
        css += 'fill-opacity:0.3;';
      }
    }
    if (css) {
      el.setAttribute('style', css);
    }
  }

  // ------------------------------------------------------- overlap metrics

  function rasterize(type, points, W, H, tolPx) {
    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = Math.max(2, tolPx * 2);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    var pts = points.map(function (p) {
      return [p[0] * W, p[1] * H];
    });

    ctx.beginPath();
    if (type === 'point') {
      ctx.arc(pts[0][0], pts[0][1], Math.max(3, tolPx * 2), 0, Math.PI * 2);
      ctx.fill();
    }
    else {
      pts.forEach(function (p, i) {
        if (i === 0) {
          ctx.moveTo(p[0], p[1]);
        }
        else {
          ctx.lineTo(p[0], p[1]);
        }
      });
      if (type === 'polygon') {
        ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      else {
        ctx.stroke();
      }
    }
    return ctx.getImageData(0, 0, W, H).data;
  }

  /** Dice coefficient 2|A∩B| / (|A|+|B|) over alpha channels. */
  function dice(a, b) {
    var A = 0;
    var B = 0;
    var I = 0;
    for (var i = 3; i < a.length; i += 4) {
      var inA = a[i] > 0;
      var inB = b[i] > 0;
      if (inA) {
        A++;
      }
      if (inB) {
        B++;
      }
      if (inA && inB) {
        I++;
      }
    }
    return (A + B) === 0 ? 0 : (2 * I) / (A + B);
  }

  /** Match metric 0..1 between one model shape and one drawn shape. */
  function matchMetric(authorShape, playerPoints, aspect, tol) {
    if (!playerPoints || playerPoints.length === 0) {
      return 0;
    }
    if (authorShape.type === 'point') {
      var dx = authorShape.points[0][0] - playerPoints[0][0];
      var dy = (authorShape.points[0][1] - playerPoints[0][1]) * aspect;
      var d = Math.sqrt(dx * dx + dy * dy);
      // 100% while the learner point sits inside the author marker (radius +
      // line width); then a linear fall to 0% once the markers no longer touch.
      // The learner reach uses TWO line widths, so the fade to 0% is gentler.
      // Sizes are in viewBox units (VB); normalise to the 0..1 space.
      var authorReach = ((authorShape.size || 12) + (authorShape.width || 3)) / VB;
      var learnerReach = (12 + 2 * 3) / VB;
      if (d <= authorReach) {
        return 1;
      }
      return Math.max(0, 1 - (d - authorReach) / learnerReach);
    }
    var W = RASTER_W;
    var H = Math.max(60, Math.min(1400, Math.round(W * aspect)));
    var tolPx = Math.max(1, tol * W);
    var a = rasterize(authorShape.type, authorShape.points, W, H, tolPx);
    var b = rasterize(authorShape.type, playerPoints, W, H, tolPx);
    return dice(a, b);
  }

  /**
   * Pair drawn shapes with model objects greedily by best metric.
   * Returns { metrics: per model object, pairs: drawnIndex -> modelIndex }.
   */
  function matchTask(modelShapes, drawnShapes, aspect, tol) {
    var m = modelShapes.map(function (a) {
      return drawnShapes.map(function (p) {
        return matchMetric(a, p, aspect, tol);
      });
    });
    var metrics = modelShapes.map(function () {
      return 0;
    });
    var pairs = {};
    var usedA = {};
    var usedP = {};
    for (;;) {
      var best = 0;
      var bi = -1;
      var bj = -1;
      for (var i = 0; i < modelShapes.length; i++) {
        if (usedA[i]) {
          continue;
        }
        for (var j = 0; j < drawnShapes.length; j++) {
          if (usedP[j]) {
            continue;
          }
          if (m[i][j] > best) {
            best = m[i][j];
            bi = i;
            bj = j;
          }
        }
      }
      if (bi < 0) {
        break;
      }
      usedA[bi] = true;
      usedP[bj] = true;
      metrics[bi] = best;
      pairs[bj] = bi;
    }
    return { metrics: metrics, pairs: pairs };
  }

  // ------------------------------------------------------------ constructor

  function DrawOnMap(params, contentId, extras) {
    var self = this;
    EventDispatcher.call(self);

    self.contentId = contentId;
    self.extras = extras || {};

    self.params = extend({
      taskDescription: '',
      tasks: [],
      behaviour: {
        navigation: 'free',
        scoring: 'threshold',
        threshold: 60,
        tolerance: 3,
        enableRetry: true,
        enableSolutionsButton: true
      },
      l10n: {
        taskLabel: 'Task @num',
        taskProgress: 'Drawn @done of @total (@type)',
        progress: 'Drawn @done of @total',
        typePoint: 'point',
        typeLine: 'line',
        typePolygon: 'area',
        undo: 'Undo',
        clear: 'Clear task',
        done: 'Shape done',
        check: 'Check',
        retry: 'Retry',
        showSolution: 'Show solution',
        result: 'You got @score out of @total points.',
        match: '@percent% match',
        noObjects: 'No tasks have been defined.',
        needMorePoints: 'Add more vertices before finishing this shape.'
      }
    }, params || {});

    self.allowMandatory = self.params.behaviour.allowMandatory === true;

    self.tasks = (Array.isArray(self.params.tasks) ? self.params.tasks : [])
      .map(function (t) {
        t = t || {};
        var type = t.objectType || 'point';
        return {
          instruction: t.instruction || '',
          appendObjectList: !!t.appendObjectList,
          type: type,
          singleObject: !!(self.params.behaviour.partsAsOne && t.singleObject),
          shapes: parseShapes(t.objects).filter(function (s) {
            return s.type === type && !s.hidden;
          })
        };
      })
      .filter(function (t) {
        return t.shapes.length > 0;
      });

    self.totalObjects = self.tasks.reduce(function (sum, t) {
      return sum + t.shapes.length;
    }, 0);

    self.aspect = 0.75;
    self.initState();

    var prev = self.extras.previousState;
    if (prev && Array.isArray(prev.drawings) &&
        prev.drawings.length === self.tasks.length) {
      self.drawings = prev.drawings.map(function (taskDrawings) {
        return Array.isArray(taskDrawings) ? taskDrawings.slice() : [];
      });
      self.current = (prev.current !== undefined) ? prev.current : self.current;
      self.checkedTasks = Array.isArray(prev.checkedTasks) ? prev.checkedTasks.slice() : self.tasks.map(function () { return false; });
    }
  }

  DrawOnMap.prototype = Object.create(EventDispatcher.prototype);
  DrawOnMap.prototype.constructor = DrawOnMap;

  DrawOnMap.prototype.initState = function () {
    var self = this;
    self.drawings = self.tasks.map(function () {
      return []; // array of completed shapes (each = array of [x, y])
    });
    self.results = null; // per task: { metrics, pairs }
    self.draft = [];
    self.current = 0;
    self.checkedTasks = self.tasks.map(function () { return false; });
    self.solutionsShown = false;
    // Vastaja-redaktor: "editable" = paranda joonist (vali/liiguta/kustuta),
    // "sequential" = joonista järjest (vana käitumine). Vaikimisi editable.
    self.editable = true; // ainus režiim: "Paranda joonist"
    self.selShape = -1;      // valitud kujund praeguse ülesande sees
    self.dragging = null;    // lohistatava tipu indeks
  };

  // --- Per-task checking helpers ------------------------------------------
  DrawOnMap.prototype.perTask = function () {
    return this.params.behaviour.checkMode === 'perTask';
  };
  DrawOnMap.prototype.taskChecked = function (ti) {
    return !!(this.checkedTasks && this.checkedTasks[ti]);
  };
  DrawOnMap.prototype.anyChecked = function () {
    return (this.checkedTasks || []).some(Boolean);
  };
  DrawOnMap.prototype.allChecked = function () {
    var self = this;
    return self.tasks.length > 0 && self.tasks.every(function (t, i) {
      return self.taskChecked(i);
    });
  };
  DrawOnMap.prototype.taskAnswered = function (ti) {
    return (this.drawings[ti] || []).length > 0;
  };
  DrawOnMap.prototype.canCheckNow = function () {
    var self = this;
    if (self.perTask()) {
      return self.current >= 0 && self.taskAnswered(self.current);
    }
    return self.tasks.length > 0 && self.tasks.every(function (t, i) {
      return self.taskAnswered(i);
    });
  };

  DrawOnMap.prototype.taskComplete = function (ti) {
    return this.drawings[ti].length >= this.tasks[ti].shapes.length;
  };

  // Shapes to draw per task = number of separate parts in the task.
  DrawOnMap.prototype.maxShapes = function (ti) {
    return this.tasks[ti].shapes.length;
  };

  DrawOnMap.prototype.canDrawMore = function (ti) {
    return this.drawings[ti].length < this.maxShapes(ti);
  };

  // ----------------------------------------------------------------- attach

  DrawOnMap.prototype.attach = function ($container) {
    var self = this;
    self.$container = $container;
    $container.addClass('h5p-drawonmap');
    $container.html('');

    var root = document.createElement('div');
    root.className = 'dom-root';
    self.root = root;
    $container[0].appendChild(root);

    if (self.params.taskDescription) {
      var desc = document.createElement('div');
      desc.className = 'dom-description';
      desc.innerHTML = self.params.taskDescription;
      root.appendChild(desc);
    }

    if (self.tasks.length === 0 || !self.params.background ||
        !self.params.background.path) {
      var msg = document.createElement('div');
      msg.className = 'dom-empty';
      msg.textContent = self.params.l10n.noObjects;
      root.appendChild(msg);
      return;
    }

    self.chipsEl = document.createElement('div');
    self.chipsEl.className = 'dom-chips';
    self.tabsEl = document.createElement('div');
    self.tabsEl.className = 'dom-tabs';
    self.chipsEl.appendChild(self.tabsEl);
    self.taskActionsEl = document.createElement('div');
    self.taskActionsEl.className = 'dom-task-actions';
    self.chipsEl.appendChild(self.taskActionsEl);
    root.appendChild(self.chipsEl);

    self.promptEl = document.createElement('div');
    self.promptEl.className = 'dom-prompt';
    self.promptEl.setAttribute('aria-live', 'polite');
    self.promptText = document.createElement('div');
    self.promptText.className = 'dom-prompt-text';
    self.promptEl.appendChild(self.promptText);
    self.resultEl = document.createElement('div');
    self.resultEl.className = 'dom-result';
    self.promptEl.appendChild(self.resultEl);
    self.endActionsEl = document.createElement('div');
    self.endActionsEl.className = 'dom-end-actions';
    self.promptEl.appendChild(self.endActionsEl);
    root.appendChild(self.promptEl);

    self.taskProgressEl = document.createElement('div');
    self.taskProgressEl.className = 'dom-task-progress';
    // Progress text intentionally not shown to the learner.

    // "Paranda joonist": lühike juhend (peidetud "joonista järjest" režiimis).
    self.helpEl = document.createElement('div');
    self.helpEl.className = 'dom-canvas-help';
    self.helpEl.innerHTML = self.params.l10n.editHelp ||
      ('Joonista kaardile klõpsides. Joone või polügooni lõpetad ' +
       'topeltklõpsuga (või vajuta nuppu „Valmis"). Valmis kujundi tippe ' +
       'saad lohistada; serva peale klõpsides lisad uue tipu; paremklõps ' +
       'eemaldab tipu või terve kujundi.');
    root.appendChild(self.helpEl);

    var wrap = document.createElement('div');
    wrap.className = 'dom-map';
    root.appendChild(wrap);
    self.mapWrap = wrap;

    var inner = document.createElement('div');
    inner.className = 'dom-map-inner';
    wrap.appendChild(inner);
    self.mapInner = inner;
    self.applyImageDisplay();

    var img = document.createElement('img');
    img.className = 'dom-image';
    img.alt = '';
    img.src = H5P.getPath(self.params.background.path, self.contentId);
    inner.appendChild(img);

    var buildOverlay = function () {
      self.svg = svgEl('svg', {
        'class': 'dom-svg',
        viewBox: '0 0 ' + VB + ' ' + Math.round(VB * self.aspect),
        preserveAspectRatio: 'none'
      });
      inner.appendChild(self.svg);
      // HTML label layer over the map (sibling of the SVG): names render as real
      // HTML, so H5P.MathDisplay/MathJax typesets LaTeX exactly like in the
      // instructions — which never works inside SVG <text>.
      self.labelLayer = document.createElement('div');
      self.labelLayer.className = 'dom-label-layer';
      inner.appendChild(self.labelLayer);
      self.svg.addEventListener('pointerdown', function (evt) {
        self.onMapClick(evt);
      });
      self.svg.addEventListener('dblclick', function (evt) {
        evt.preventDefault();
        self.finishDraft();
      });
      self.svg.addEventListener('pointermove', function (evt) {
        self.onPointerMove(evt);
      });
      self.svg.addEventListener('pointerup', function (evt) {
        self.onPointerUp(evt);
      });
      self.svg.addEventListener('pointercancel', function (evt) {
        self.onPointerUp(evt);
      });
      self.svg.addEventListener('contextmenu', function (evt) {
        if (self.editable) {
          evt.preventDefault();
          self.removeAtTarget(evt.target);
        }
      });
      self.refresh();
      self.trigger('resize');
    };

    self.progressEl = document.createElement('span');
    self.progressEl.className = 'dom-progress';
    // Overall progress text intentionally not shown to the learner.

    // Transient feedback lives in the prompt panel (no empty status strip
    // under the map). It collapses to nothing when there is no message.
    self.feedbackEl = document.createElement('div');
    self.feedbackEl.className = 'dom-feedback';
    self.feedbackEl.setAttribute('aria-live', 'assertive');
    self.promptEl.appendChild(self.feedbackEl);

    // Buttons are created in a detached container, then placed into the right
    // areas: answering actions into the tab row, end actions into the panel.
    self.buttonsEl = document.createElement('div');
    self.buttonsEl.className = 'dom-buttons';

    self.undoBtn = self.makeButton(self.params.l10n.undo, 'secondary', function () {
      if (self.draft.length > 0) {
        self.draft.pop();
      }
      else if (self.current >= 0 && self.drawings[self.current].length > 0) {
        self.drawings[self.current].pop();
      }
      self.refresh();
    });
    // "Clear task" removed from the player view — it duplicates "Undo".
    // Kept as a detached element so refresh() references stay valid.
    self.clearBtn = document.createElement('button');
    self.clearBtn.style.display = 'none';
    self.doneBtn = self.makeButton(self.params.l10n.done, 'primary', function () {
      self.finishDraft();
    });
    self.checkBtn = self.makeButton(self.params.l10n.check, 'primary', function () {
      self.check();
    });
    self.solutionBtn = self.makeButton(self.params.l10n.showSolution, 'primary',
      function () {
        self.showSolutions();
      });
    self.viewAnswerBtn = self.makeButton(
      self.params.l10n.viewAnswer || 'Minu vastus', 'primary', function () {
        self.solutionsShown = false;
        self.refresh();
      });
    self.retryBtn = self.makeButton(self.params.l10n.retry, 'primary', function () {
      self.resetTask();
    });

    // "Undo" ("Võta tagasi") and "Done" ("Kujund valmis") removed from the
    // player view per author request. Shapes are completed with a double-click
    // (see the dblclick handler); the buttons stay as detached elements so
    // refresh()'s display toggles remain harmless no-ops.
    self.taskActionsEl.appendChild(self.checkBtn);
    // End actions -> instruction panel, alongside the result.
    self.endActionsEl.appendChild(self.solutionBtn);
    self.endActionsEl.appendChild(self.viewAnswerBtn);
    self.endActionsEl.appendChild(self.retryBtn);

    // Build the overlay only after every element refresh() touches exists.
    // The image is the only element giving the content its height. Reserve
    // the correct aspect ratio BEFORE the pixels load (width/height
    // attributes + CSS width:100% make the browser compute it), otherwise
    // the iframe embed measures ~0 height and collapses (seen in Lumi).
    if (self.params.background.width && self.params.background.height) {
      self.aspect = self.params.background.height / self.params.background.width;
      img.setAttribute('width', self.params.background.width);
      img.setAttribute('height', self.params.background.height);
      buildOverlay();
    }
    else {
      img.addEventListener('load', function () {
        self.aspect = img.naturalHeight / img.naturalWidth;
        buildOverlay();
      });
    }

    // Re-measure the iframe once the actual pixels have arrived.
    img.addEventListener('load', function () {
      self.trigger('resize');
    });

    if (self.taskChecked(self.current)) {
      self.check(true);
    }
  };

  DrawOnMap.prototype.makeButton = function (label, kind, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dom-button dom-button-' + kind;
    btn.textContent = label;
    btn.style.display = 'none';
    btn.addEventListener('click', onClick);
    this.buttonsEl.appendChild(btn);
    return btn;
  };

  DrawOnMap.prototype.typeName = function (type) {
    var l = this.params.l10n;
    return type === 'point' ? l.typePoint
      : (type === 'line' ? l.typeLine : l.typePolygon);
  };

  // ------------------------------------------------------------ interaction

  DrawOnMap.prototype.eventPos = function (evt) {
    var rect = this.svg.getBoundingClientRect();
    var x = (evt.clientX - rect.left) / rect.width;
    var y = (evt.clientY - rect.top) / rect.height;
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  };

  DrawOnMap.prototype.onMapClick = function (evt) {
    var self = this;
    var ti = self.current;
    if (self.taskChecked(self.current) || ti < 0) {
      return;
    }
    var pos = self.eventPos(evt);
    var seq = !self.editable; // "joonista järjest" — vana lihtne käitumine

    // --- "Joonista järjest": vana loogika ---
    if (seq) {
      if (!self.canDrawMore(ti)) {
        return;
      }
      if (self.tasks[ti].type === 'point') {
        self.draft = [pos];
        self.finishDraft();
        return;
      }
      self.draft.push(pos);
      self.refresh();
      return;
    }

    // --- "Paranda joonist": joonistamine JA muutmine ühes režiimis ---

    // Pooleliolev joon/polügoon: klõpsud lisavad tippe, topeltklõps lõpetab
    // (SVG ehitatakse klõpsude vahel uuesti, mistõttu natiivne dblclick
    // pole usaldusväärne — tuvastame topeltklõpsu ise).
    if (self.draft.length) {
      var now = Date.now();
      if ((now - (self._lastClickTime || 0)) < 400 && self._lastClickPos &&
          Math.abs(pos[0] - self._lastClickPos[0]) < 0.025 &&
          Math.abs(pos[1] - self._lastClickPos[1]) < 0.025) {
        self._lastClickTime = 0;
        self.finishDraft();
        return;
      }
      self._lastClickTime = now;
      self._lastClickPos = pos;
      self.draft.push(pos);
      self.refresh();
      return;
    }

    // Olemasolevate kujundite muutmine: tipp / serv / valik.
    var target = evt.target;
    if (target.dataset && target.dataset.vertex !== undefined &&
        self.selShape >= 0) {
      self.dragging = parseInt(target.dataset.vertex, 10);
      try { self.svg.setPointerCapture(evt.pointerId); } catch (e) {}
      evt.preventDefault();
      return;
    }
    if (self.tryInsertOnEdge(pos, evt)) {
      evt.preventDefault();
      return;
    }
    if (target.dataset && target.dataset.shape !== undefined) {
      self.selShape = parseInt(target.dataset.shape, 10);
      self.refresh();
      return;
    }

    // Tühi koht: alusta uut kujundit, kui saab veel joonistada.
    if (self.canDrawMore(ti)) {
      if (self.tasks[ti].type === 'point') {
        self.draft = [pos];
        self.finishDraft(); // valib uue punkti kohe muutmiseks
      }
      else {
        self.draft = [pos];
        self._lastClickTime = Date.now();
        self._lastClickPos = pos;
        self.selShape = -1;
        self.refresh();
      }
      return;
    }

    // Ülesanne täis: tühjale klõpsates tühista valik.
    self.selShape = -1;
    self.refresh();
  };

  DrawOnMap.prototype.onPointerMove = function (evt) {
    var self = this;
    if (!self.editable || self.dragging === null ||
        self.dragging === undefined || self.selShape < 0) {
      return;
    }
    var pts = self.drawings[self.current] &&
      self.drawings[self.current][self.selShape];
    if (!pts) {
      return;
    }
    pts[self.dragging] = self.eventPos(evt);
    self.refresh();
  };

  DrawOnMap.prototype.onPointerUp = function (evt) {
    var self = this;
    if (self.dragging !== null && self.dragging !== undefined) {
      self.dragging = null;
      try { self.svg.releasePointerCapture(evt.pointerId); } catch (e) {}
      self.refresh();
    }
  };

  // Klõps valitud joone/polügooni serva lähedal lisab sinna uue tipu ja
  // alustab selle lohistamist. Tagastab true, kui tipp lisati.
  DrawOnMap.prototype.tryInsertOnEdge = function (pos, evt) {
    var self = this;
    if (self.selShape < 0) {
      return false;
    }
    var type = self.tasks[self.current].type;
    if (type === 'point') {
      return false;
    }
    var pts = self.drawings[self.current][self.selShape];
    if (!pts || pts.length < 2) {
      return false;
    }
    var near = nearestSegment(pts, pos, type === 'polygon');
    if (Math.sqrt(near.distSq) > 0.03) {
      return false;
    }
    pts.splice(near.index, 0, pos);
    self.dragging = near.index;
    try { self.svg.setPointerCapture(evt.pointerId); } catch (e) {}
    self.refresh();
    return true;
  };

  // Paremklõps: eemalda tipp või terve kujund.
  DrawOnMap.prototype.removeAtTarget = function (target) {
    var self = this;
    if (!self.editable || !target || !target.dataset) {
      return false;
    }
    var ds = target.dataset;
    if (ds.vertex !== undefined && self.selShape >= 0) {
      if (self.tasks[self.current].type === 'point') {
        self.removeShapeAt(self.selShape);
      }
      else {
        self.removeVertex(parseInt(ds.vertex, 10));
      }
      return true;
    }
    if (ds.shape !== undefined) {
      self.removeShapeAt(parseInt(ds.shape, 10));
      return true;
    }
    return false;
  };

  DrawOnMap.prototype.removeShapeAt = function (idx) {
    var self = this;
    var arr = self.drawings[self.current];
    if (!arr || idx < 0 || idx >= arr.length) {
      return;
    }
    arr.splice(idx, 1);
    self.selShape = -1;
    self.dragging = null;
    self.refresh();
  };

  DrawOnMap.prototype.removeVertex = function (vi) {
    var self = this;
    if (self.selShape < 0) {
      return;
    }
    var type = self.tasks[self.current].type;
    if (type === 'point') {
      return;
    }
    var pts = self.drawings[self.current][self.selShape];
    var min = type === 'polygon' ? 3 : 2;
    if (!pts || pts.length <= min) {
      return; // hoia kujund kehtivana
    }
    pts.splice(vi, 1);
    self.dragging = null;
    self.refresh();
  };

  DrawOnMap.prototype.finishDraft = function () {
    var self = this;
    var ti = self.current;
    if (self.taskChecked(self.current) || ti < 0) {
      return;
    }
    if (self.draft.length === 0) {
      return; // midagi pole joonistamisel — vaikne no-op (nt korduv dblclick)
    }
    var type = self.tasks[ti].type;
    var min = type === 'polygon' ? 3 : (type === 'line' ? 2 : 1);
    if (self.draft.length < min) {
      self.flashFeedback(self.params.l10n.needMorePoints, 'neutral');
      return;
    }
    self.drawings[ti].push(self.draft.slice());
    self.draft = [];

    if (self.editable) {
      // "Paranda joonist": vali äsja loodud kujund, et seda saaks KOHE muuta;
      // ülesannet ei vahetata automaatselt (vastaja parandab ja liigub kiipidel).
      self.selShape = self.drawings[ti].length - 1;
      self.refresh();
      return;
    }

    // "Joonista järjest": vana auto-edasiliikumine.
    self.selShape = -1;
    if (self.taskComplete(ti)) {
      var next = -1;
      for (var i = 0; i < self.tasks.length; i++) {
        if (!self.taskComplete(i)) {
          next = i;
          break;
        }
      }
      self.current = next; // -1 when everything is drawn
    }
    else if (self.params.behaviour.navigation !== 'fixed') {
      // Free navigation: stay on the task until it is complete; the learner
      // may switch via the chips. (No change to current.)
    }
    self.refresh();
  };

  // ------------------------------------------------------------- rendering

  DrawOnMap.prototype.toVB = function (p) {
    return [p[0] * VB, p[1] * VB * this.aspect];
  };

  DrawOnMap.prototype.drawLabelOnly = function (points, name, labelPos) {
    if (!name) {
      return;
    }
    this.addLabel(centroid(points), name, labelPos, false);
  };

  // Place an HTML label in the overlay layer at a normalized (0..1) position.
  DrawOnMap.prototype.addLabel = function (pos, name, labelPos, aboveDefault, state) {
    if (!this.labelLayer) {
      return;
    }
    var lp = labelPos;
    var boxed = this.params.behaviour.labelStyle === 'box';
    var div = document.createElement('div');
    var cls = 'dom-label';
    if (boxed) { cls += ' dom-label-box'; }
    else if (!lp && aboveDefault) { cls += ' dom-label-above'; }
    if (state) { cls += ' dom-label-' + state; }
    div.className = cls;
    div.style.left = (pos[0] * 100) + '%';
    div.style.top = (pos[1] * 100) + '%';
    // Only override position when the author actually chose it, so existing
    // content renders exactly as before.
    if (lp) {
      div.style.transform = labelTransform(lp);
    }
    else if (boxed) {
      div.style.transform = labelTransform(aboveDefault ? 'n' : 'c');
    }
    div.innerHTML = name || '';
    this.labelLayer.appendChild(div);
  };

  DrawOnMap.prototype.drawShape =
      function (type, points, cls, labelText, author, idx, withVertices) {
    var self = this;
    var pts = points.map(function (p) {
      return self.toVB(p);
    });
    var el;
    if (type === 'point') {
      el = svgEl('circle', {
        cx: pts[0][0], cy: pts[0][1], r: (author && author.size) || 12,
        'class': 'dom-shape ' + cls,
        'vector-effect': 'non-scaling-stroke'
      });
    }
    else {
      var str = pts.map(function (p) {
        return p[0] + ',' + p[1];
      }).join(' ');
      el = svgEl(type === 'polygon' ? 'polygon' : 'polyline', {
        points: str, 'class': 'dom-shape ' + cls,
        'vector-effect': 'non-scaling-stroke'
      });
    }
    applyStyle(el, author);
    if (idx !== null && idx !== undefined) {
      el.setAttribute('data-shape', idx);
    }
    self.svg.appendChild(el);

    // Valitud kujundi tippude käepidemed (lohistamiseks / kustutamiseks).
    if (withVertices) {
      pts.forEach(function (p, vi) {
        self.svg.appendChild(svgEl('circle', {
          cx: p[0], cy: p[1], r: 6, 'class': 'dom-vertex', 'data-vertex': vi,
          'vector-effect': 'non-scaling-stroke'
        }));
      });
    }

    if (labelText) {
      var lblState = cls.indexOf('dom-player-correct') >= 0 ? 'correct'
        : (cls.indexOf('dom-player-wrong') >= 0 ? 'wrong' : '');
      self.addLabel(centroid(points), labelText,
        author && author.labelPos, true, lblState);
    }
  };

  DrawOnMap.prototype.applyImageDisplay = function () {
    var self = this;
    var wrap = self.mapWrap;
    if (!wrap) {
      return;
    }
    var d = self.params.imageDisplay || {};
    wrap.style.width = '';
    wrap.style.maxWidth = '';
    wrap.style.margin = '';
    if (d.widthMode === 'percent') {
      wrap.style.width = Math.min(100, Math.max(10, d.widthPercent || 60)) + '%';
      wrap.style.margin = '0 auto';
    }
    else if (d.widthMode === 'pixels') {
      wrap.style.width = Math.max(100, d.widthPixels || 800) + 'px';
      wrap.style.maxWidth = '100%';
      wrap.style.margin = '0 auto';
    }
    wrap.style.maxHeight = '';
    wrap.style.overflowY = '';
    if (d.verticalScroll) {
      wrap.style.maxHeight = Math.max(100, d.scrollHeight || 500) + 'px';
      wrap.style.overflowY = 'auto';
    }
  };

  // Build the instruction, optionally auto-appending the names of the task's
  // included (non-hidden) objects, comma-separated.
  DrawOnMap.prototype.renderInstruction = function (el, task) {
    el.innerHTML = task.instruction || '';
    if (task.appendObjectList) {
      var names = task.shapes.map(function (s) {
        return s.name;
      }).filter(function (n) {
        return n;
      }).join(', ');
      if (names) {
        var target = el.lastElementChild || el;
        var span = document.createElement('span');
        span.className = 'dom-objlist';
        span.innerHTML = names;
        target.appendChild(span);
      }
    }
  };

  DrawOnMap.prototype.refresh = function () {
    var self = this;
    if (!self.svg) {
      return;
    }
    self.svg.innerHTML = '';
    if (self.labelLayer) {
      self.labelLayer.innerHTML = '';
    }
    var threshold = self.params.behaviour.threshold / 100;
    var playing = self.perTask()
      ? (self.current >= 0 && !self.taskChecked(self.current))
      : !self.anyChecked();

    // Learner drawings
    self.tasks.forEach(function (task, ti) {
      // Not shown while the correct solution is displayed.
      if (self.solutionsShown) { return; }
      // "separate" results: only the current task's drawings; "combined": all.
      if ((self.perTask() ||
           self.params.behaviour.resultsDisplay === 'separate') &&
          ti !== self.current) {
        return;
      }
      self.drawings[ti].forEach(function (drawn, di) {
        var cls = 'dom-player';
        var label = null;
        if (self.taskChecked(ti) && self.results) {
          var res = self.results[ti];
          var mi = res.pairs[di];
          var metric = (mi !== undefined) ? res.metrics[mi] : 0;
          cls = metric >= threshold ? 'dom-player-correct' : 'dom-player-wrong';
          label = ((mi !== undefined && !task.shapes[mi].noName)
            ? task.shapes[mi].name + ' — ' : '') +
            (self.params.l10n.match || '').replace('@percent', Math.round(metric * 100));
        }
        var editNow = self.editable && playing && ti === self.current;
        var sel = editNow && di === self.selShape;
        self.drawShape(task.type, drawn,
          cls + (sel ? ' dom-selected' : '') + (editNow ? ' dom-editable' : ''),
          label, null, editNow ? di : null, sel);
      });
    });

    // Model solutions
    if (self.solutionsShown) {
      var mode = self.params.behaviour.solutionShows || 'both';
      self.tasks.forEach(function (task, ti) {
        if ((self.perTask() ||
             self.params.behaviour.resultsDisplay === 'separate') &&
            ti !== self.current) {
          return;
        }
        // Reveal a solution only for a task that has actually been checked.
        if (!self.taskChecked(ti)) { return; }
        task.shapes.forEach(function (shape) {
          if (mode === 'names') {
            self.drawLabelOnly(shape.points, shape.noName ? null : shape.name, shape.labelPos);
          }
          else {
            var nm = (mode === 'both' && !shape.noName)
              ? shape.name : null;
            self.drawShape(task.type, shape.points, 'dom-solution', nm, shape);
          }
        });
      });
    }

    // Draft in progress
    if (self.draft.length && self.current >= 0) {
      var type = self.tasks[self.current].type;
      if (type === 'point') {
        self.drawShape('point', self.draft, 'dom-draft');
      }
      else {
        var dpts = self.draft.map(function (p) {
          return self.toVB(p);
        });
        self.svg.appendChild(svgEl('polyline', {
          points: dpts.map(function (p) {
            return p[0] + ',' + p[1];
          }).join(' '),
          'class': 'dom-draft',
          'vector-effect': 'non-scaling-stroke'
        }));
        dpts.forEach(function (p) {
          self.svg.appendChild(svgEl('circle', {
            cx: p[0], cy: p[1], r: 6, 'class': 'dom-draft-vertex',
            'vector-effect': 'non-scaling-stroke'
          }));
        });
      }
    }

    // Prompt + task progress
    if (playing && self.current >= 0) {
      var task = self.tasks[self.current];
      self.renderInstruction(self.promptText, task);
      self.taskProgressEl.textContent = (self.params.l10n.taskProgress || '')
        .replace('@done', self.drawings[self.current].length)
        .replace('@total', task.shapes.length)
        .replace('@type', self.typeName(task.type));
    }
    else {
      self.promptText.innerHTML = '';
      self.taskProgressEl.textContent = '';
    }

    self.renderChips();

    // Overall progress
    var done = self.drawings.reduce(function (sum, d) {
      return sum + d.length;
    }, 0);
    self.progressEl.textContent = (self.params.l10n.progress || '')
      .replace('@done', done)
      .replace('@total', self.totalObjects);

    // Buttons
    var drawing = playing && self.current >= 0;
    if (self.helpEl) {
      self.helpEl.style.display = (self.editable && playing) ? '' : 'none';
    }
    if (self.editable) {
      // Pooleliolevat joont/polügooni saab tagasi võtta või lõpetada.
      self.undoBtn.style.display =
        (drawing && self.draft.length > 0) ? '' : 'none';
      self.doneBtn.style.display =
        (drawing && self.draft.length > 0) ? '' : 'none';
      self.clearBtn.style.display = 'none';
    }
    else {
      self.undoBtn.style.display = (drawing &&
        (self.draft.length > 0 || self.drawings[self.current].length > 0))
        ? '' : 'none';
      self.clearBtn.style.display = 'none';
      self.doneBtn.style.display =
        (drawing && !self.taskComplete(self.current)) ? '' : 'none';
    }
    var canCheck = self.perTask()
      ? (!self.taskChecked(self.current) && self.canCheckNow())
      : (!self.anyChecked() && self.canCheckNow());
    self.checkBtn.style.display =
      (canCheck && self.draft.length === 0) ? '' : 'none';
    self.viewAnswerBtn.style.display =
      (self.solutionsShown &&
       (self.perTask() ? self.taskChecked(self.current) : true))
        ? '' : 'none';
    self.solutionBtn.style.display =
      ((self.perTask() ? self.taskChecked(self.current) : self.anyChecked()) &&
       !self.solutionsShown &&
       self.params.behaviour.enableSolutionsButton) ? '' : 'none';
    self.retryBtn.style.display =
      (self.allChecked() && self.params.behaviour.enableRetry) ? '' : 'none';
    // End-actions area only appears once the current task's results are shown;
    // the score line only once every task is checked.
    self.endActionsEl.style.display =
      ((self.perTask() ? self.taskChecked(self.current) : self.anyChecked()) ||
       self.solutionsShown) ? '' : 'none';
    self.resultEl.style.display = self.allChecked() ? '' : 'none';

    // Map cursor: author-chosen while answering; locked (no interaction) once
    // results are shown, so objects can no longer be selected/dragged out.
    if (self.svg) {
      var locked = self.taskChecked(self.current);
      self.svg.style.cursor = locked ? 'default'
        : (self.params.behaviour.mapCursor === 'crosshair' ? 'crosshair' : 'default');
      self.svg.style.pointerEvents = locked ? 'none' : '';
    }

    // Render any HTML/LaTeX in the rebuilt labels and instruction.
    self.typesetMath();

    // Re-measure so the host iframe grows to fit the current content and no
    // buttons get clipped at the bottom after interactions.
    self.trigger('resize');
  };

    DrawOnMap.prototype.typesetMath = function () {
    var self = this;
    var root = self.root || self.mapWrap;
    if (!root) { return; }
    // H5P.MathDisplay loeb event.data.$target (jQuery), seega EI tohi saata
    // "elements". Saadame kanoonilise domChanged'i nii instantsil (bubbles/
    // external) kui ka otse välisdispetšeril — see katab nii Moodle'i kui ka
    // Lumi MathDisplay seadistused. Moodle'il on lisaks elav MutationObserver,
    // Lumi tugineb just sellele sündmusele, seepärast vorming peab olema õige.
    var data = {
      '$target': (window.H5P && H5P.jQuery) ? H5P.jQuery(root) : null,
      library: 'H5P.DrawOnMap', key: 'newDom'
    };
    try {
      if (typeof self.trigger === 'function') {
        self.trigger('domChanged', data, { bubbles: true, external: true });
      }
    }
    catch (e) { /* ignore */ }
    try {
      if (window.H5P && H5P.externalDispatcher) {
        H5P.externalDispatcher.trigger('domChanged', data);
      }
    }
    catch (e) { /* ignore */ }
    // Otsene MathJax varuvariant (v3, siis v2).
    try {
      if (window.MathJax) {
        if (typeof window.MathJax.typesetPromise === 'function') {
          window.MathJax.typesetPromise([root]);
        }
        else if (window.MathJax.Hub && window.MathJax.Hub.Queue) {
          window.MathJax.Hub.Queue(['Typeset', window.MathJax.Hub, root]);
        }
      }
    }
    catch (e) { /* MathDisplay observer will catch it otherwise */ }
  };

  DrawOnMap.prototype.renderChips = function () {
    var self = this;
    self.tabsEl.innerHTML = '';
    var threshold = self.params.behaviour.threshold / 100;

    self.tasks.forEach(function (task, ti) {
      var chip = document.createElement('button');
      chip.type = 'button';
      var cls = 'dom-chip';
      var sep = self.params.behaviour.resultsDisplay === 'separate';
      var answering = !self.taskChecked(self.current);
      if (ti === self.current && (sep || answering || self.perTask())) {
        cls += ' dom-chip-active';
      }
      chip.className = cls;

      // Task number in a circle.
      var num = document.createElement('span');
      num.className = 'dom-chip-num';
      num.textContent = ti + 1;
      chip.appendChild(num);

      if (self.taskChecked(ti) && self.results) {
        // Per-task partial result, object-based: correct objects vs wrong
        // objects that count toward the max (a missed/wrong optional object is
        // not shown as wrong, since it carries no penalty).
        var objs = self.objectResults(self.results)[ti];
        var correct = objs.filter(function (o) { return o.correct; }).length;
        var wrong = objs.filter(function (o) {
          return o.inMax && !o.correct;
        }).length;
        var counts = document.createElement('span');
        counts.className = 'dom-chip-counts';
        var ok = document.createElement('span');
        ok.className = 'dom-chip-ok';
        ok.textContent = '\u2713 ' + correct;
        var no = document.createElement('span');
        no.className = 'dom-chip-no';
        no.textContent = '\u2717 ' + wrong;
        counts.appendChild(ok);
        counts.appendChild(no);
        chip.appendChild(counts);
      }
      else {
        var prog = document.createElement('span');
        prog.className = 'dom-chip-prog';
        prog.textContent = self.drawings[ti].length + ' | ' + task.shapes.length;
        chip.appendChild(prog);
      }

      var free = self.params.behaviour.navigation !== 'fixed';
      // After checking or showing the solution, tasks stay navigable in
      // "separate" results mode.
      chip.disabled = self.perTask()
        ? !free
        : (answering ? !free : !sep);
      chip.addEventListener('click', function () {
        if (chip.disabled) {
          return;
        }
        self.draft = [];
        self.current = ti;
        self.selShape = -1;
        self.dragging = null;
        // Moving to a not-yet-checked task leaves the solution view.
        if (self.perTask() && !self.taskChecked(ti)) {
          self.solutionsShown = false;
        }
        self.refresh();
      });
      self.tabsEl.appendChild(chip);
    });
  };

  DrawOnMap.prototype.flashFeedback = function (text, kind) {
    var self = this;
    self.feedbackEl.textContent = text;
    self.feedbackEl.className = 'dom-feedback dom-feedback-' + kind;
    clearTimeout(self.feedbackTimer);
    self.feedbackTimer = setTimeout(function () {
      self.feedbackEl.textContent = '';
    }, 2200);
  };

  // ------------------------------------------------------------- evaluation

  DrawOnMap.prototype.computeResults = function () {
    var self = this;
    var tol = self.params.behaviour.tolerance / 100;
    return self.tasks.map(function (task, ti) {
      return matchTask(task.shapes, self.drawings[ti], self.aspect, tol);
    });
  };

  // Per-task object results, applying "parts as one object" and the mandatory
  // rules. Returns, per task, an array of objects: { metric, correct, inMax }.
  //  - single-object task with mandatory OFF: all parts = ONE object (avg match);
  //  - otherwise each shape is one object; when mandatory objects are allowed,
  //    an optional object counts toward the maximum only when it is correct
  //    (so a missed/ wrong optional object is never a penalty).
  DrawOnMap.prototype.objectResults = function (results) {
    var self = this;
    results = results || self.results || self.computeResults();
    var threshold = self.params.behaviour.threshold / 100;
    var allowMand = self.allowMandatory;
    return self.tasks.map(function (task, ti) {
      var metrics = results[ti].metrics;
      if (task.singleObject && !allowMand) {
        var avg = metrics.length
          ? metrics.reduce(function (s, m) { return s + m; }, 0) / metrics.length
          : 0;
        return [{ metric: avg, correct: avg >= threshold, inMax: true }];
      }
      return task.shapes.map(function (shape, i) {
        var m = metrics[i] || 0;
        var correct = m >= threshold;
        var mandatory = !allowMand || shape.mandatory !== false;
        return { metric: m, correct: correct, inMax: mandatory || correct };
      });
    });
  };

  DrawOnMap.prototype.scoreFromResults = function (results) {
    var n = 0;
    this.objectResults(results).forEach(function (objs) {
      objs.forEach(function (o) {
        if (o.correct) { n++; }
      });
    });
    return n;
  };

  DrawOnMap.prototype.maxFromResults = function (results) {
    var n = 0;
    this.objectResults(results).forEach(function (objs) {
      objs.forEach(function (o) {
        if (o.inMax) { n++; }
      });
    });
    return Math.max(1, n);
  };

  DrawOnMap.prototype.check = function (silent) {
    var self = this;
    self.solutionsShown = false;
    self.draft = [];
    if (self.perTask()) {
      if (self.current >= 0) { self.checkedTasks[self.current] = true; }
    }
    else {
      self.checkedTasks = self.tasks.map(function () { return true; });
      self.current = -1;
    }
    self.results = self.computeResults();

    var score = self.scoreFromResults(self.results);
    var max = self.getMaxScore();
    var pct = self.averagePercent();

    // Score line + xAPI only once every task has been checked.
    if (self.allChecked()) {
      self.resultEl.textContent = self.formatResult(score, max, pct);
    }
    else {
      self.resultEl.textContent = '';
    }
    self.refresh();

    if (!silent && self.allChecked()) {
      var xEvent = self.createXAPIEventTemplate('answered');
      var def = xEvent.getVerifiedStatementValue(['object', 'definition']);
      def.description = { 'en-US': self.params.taskDescription || 'Draw on Map' };
      def.type = 'http://adlnet.gov/expapi/activities/cmi.interaction';
      def.interactionType = 'other';
      xEvent.setScoredResult(score, max, self, true, score >= max);
      // Report the drawing accuracy (average % match) too, so the teacher sees
      // it in Moodle alongside the points score.
      if (xEvent.data.statement.result) {
        xEvent.data.statement.result.response = pct + '%';
        var ext = xEvent.data.statement.result.extensions || {};
        ext['https://h5p.org/x-api/drawonmap-accuracy'] = pct;
        xEvent.data.statement.result.extensions = ext;
      }
      self.trigger(xEvent);
    }
  };

  // Average match across every object, as a whole-number percentage.
  DrawOnMap.prototype.averagePercent = function () {
    var metrics = [];
    this.objectResults().forEach(function (objs) {
      objs.forEach(function (o) { metrics.push(o.metric); });
    });
    if (!metrics.length) {
      return 0;
    }
    var sum = metrics.reduce(function (s, m) {
      return s + m;
    }, 0);
    return Math.round((sum / metrics.length) * 100);
  };

  // Result line: "You got @score out of @total points (@percent%)." If the
  // (possibly older) l10n string has no @percent placeholder, the percentage is
  // inserted before the trailing period.
  DrawOnMap.prototype.formatResult = function (score, max, pct) {
    var txt = (this.params.l10n.result ||
      'You got @score out of @total points (@percent%).')
      .replace('@score', score).replace('@total', max);
    if (txt.indexOf('@percent') >= 0) {
      return txt.replace('@percent', pct);
    }
    var hadPeriod = /\.\s*$/.test(txt);
    txt = txt.replace(/\.\s*$/, '');
    return txt + ' (' + pct + '%)' + (hadPeriod ? '.' : '');
  };

  // -------------------------------------------------- question type contract

  DrawOnMap.prototype.getAnswerGiven = function () {
    return this.anyChecked() || this.drawings.some(function (d) {
      return d.length > 0;
    });
  };

  DrawOnMap.prototype.getScore = function () {
    var results = this.results || this.computeResults();
    return this.scoreFromResults(results);
  };

  DrawOnMap.prototype.getMaxScore = function () {
    return this.maxFromResults(this.results || this.computeResults());
  };

  DrawOnMap.prototype.showSolutions = function () {
    var self = this;
    if (!self.anyChecked()) {
      self.check(true);
    }
    self.solutionsShown = true;
    self.refresh();
  };

  DrawOnMap.prototype.resetTask = function () {
    var self = this;
    self.initState();
    self.resultEl.textContent = '';
    self.feedbackEl.textContent = '';
    self.refresh();
  };

  // ------------------------------------------- tulemused Moodle'ile (xAPI)

  /**
   * Iga ülesande punktid { raw, max } — sama arvestus mis koondskooril —,
   * ülesande keskmine kattuvus protsentides (pct) ja objektide kaupa tulemus
   * items: [{ label, correct, inMax }]; label = "nimi — @percent% kattuvus"
   * (sama vorm mis kaardil).
   */
  DrawOnMap.prototype.getTaskScores = function () {
    var self = this;
    var matchTxt = self.params.l10n.match || '@percent%';
    return self.objectResults().map(function (objs, ti) {
      var shapes = self.tasks[ti].shapes;
      var names = shapes.map(function (s, i) {
        return stripTags(s.name).replace(/\s+/g, ' ').trim() || ('#' + (i + 1));
      });
      var raw = 0;
      var max = 0;
      var sum = 0;
      var items = objs.map(function (o, k) {
        if (o.correct) { raw++; }
        if (o.inMax) { max++; }
        sum += o.metric;
        // Üks objekt mitmest osast: rida kannab kõigi osade nimesid.
        var name = (objs.length !== shapes.length) ? names.join(', ') : names[k];
        var pct = Math.round(o.metric * 100);
        return { label: name + ' — ' + matchTxt.replace('@percent', pct), correct: o.correct, inMax: o.inMax };
      });
      return { raw: raw, max: max, items: items,
        pct: objs.length ? Math.round((sum / objs.length) * 100) : 0 };
    });
  };

  /**
   * Ülesannete kaupa xAPI-laused (getXAPIData lapsed). Objekti ID saab lõppu
   * "?subContentId=task-N": Moodle (mod_h5pactivity) seob sellised laused
   * sama katse alla. Tüüp 'choice': Moodle'i aruandes on iga objekt rida
   * (õige vastus / õpilase vastus) ja all ülesande skoor. firstNum on
   * esimese ülesande number (vaikimisi 1); OnMap annab siia oma sakinumbri.
   */
  DrawOnMap.prototype.getXAPITaskStatements = function (firstNum) {
    var self = this;
    var n0 = firstNum || 1;
    return self.getTaskScores().map(function (sc, ti) {
      var num = n0 + ti;
      var event = self.createXAPIEventTemplate('answered');
      var st = event.data.statement;
      var parentId = st.object.id || '';
      st.object.id = parentId +
        (parentId.indexOf('?subContentId=') >= 0 ? '-' : '?subContentId=') +
        'task-' + num;
      var definition = event.getVerifiedStatementValue(['object', 'definition']);
      var label = String(self.params.l10n.taskLabel || '@num').replace('@num', num);
      var text = stripTags(self.tasks[ti].instruction).replace(/\s+/g, ' ').trim();
      definition.description = { 'en-US': text ? label + ': ' + text : label };
      definition.type = 'http://adlnet.gov/expapi/activities/cmi.interaction';
      definition.interactionType = 'choice';
      definition.choices = sc.items.map(function (it, k) {
        return { id: String(k), description: { 'en-US': it.label } };
      });
      definition.correctResponsesPattern = [sc.items.map(function (it, k) {
        return it.inMax ? String(k) : null;
      }).filter(function (x) { return x !== null; }).join('[,]')];
      event.setScoredResult(sc.raw, sc.max, self, true, sc.raw >= sc.max);
      // Ülesande joonistamise täpsus (keskmine kattuvus %), nagu koondlauses.
      if (st.result) {
        st.result.response = sc.items.map(function (it, k) {
          return it.correct ? String(k) : null;
        }).filter(function (x) { return x !== null; }).join('[,]');
        st.result.extensions = st.result.extensions || {};
        st.result.extensions['https://h5p.org/x-api/drawonmap-accuracy'] = sc.pct;
      }
      st.context = st.context || {};
      st.context.contextActivities = st.context.contextActivities || {};
      st.context.contextActivities.parent = [{ id: parentId, objectType: 'Activity' }];
      return { statement: st };
    });
  };

  DrawOnMap.prototype.getXAPIData = function () {
    var self = this;
    var event = self.createXAPIEventTemplate('answered');
    var definition = event.getVerifiedStatementValue(['object', 'definition']);
    definition.description = {
      'en-US': self.params.taskDescription || 'Draw on Map'
    };
    definition.type = 'http://adlnet.gov/expapi/activities/cmi.interaction';
    // 'compound': koondlause, mille üksikasjad on lastes (ülesannete kaupa).
    definition.interactionType = 'compound';
    event.setScoredResult(self.getScore(), self.getMaxScore(), self, true,
      self.getScore() >= self.getMaxScore());
    // Drawing accuracy (average % match) for the teacher in Moodle.
    var pct = self.averagePercent();
    if (event.data.statement.result) {
      event.data.statement.result.response = pct + '%';
      var ext = event.data.statement.result.extensions || {};
      ext['https://h5p.org/x-api/drawonmap-accuracy'] = pct;
      event.data.statement.result.extensions = ext;
    }
    return {
      statement: event.data.statement,
      children: self.getXAPITaskStatements(1)
    };
  };

  DrawOnMap.prototype.getTitle = function () {
    return H5P.createTitle((this.extras.metadata &&
      this.extras.metadata.title) || 'Draw on Map');
  };

  DrawOnMap.prototype.getCurrentState = function () {
    var self = this;
    if (!self.getAnswerGiven()) {
      return;
    }
    return {
      drawings: self.drawings,
      current: self.current,
      checkedTasks: self.checkedTasks
    };
  };

  return DrawOnMap;
})(H5P.jQuery, H5P.EventDispatcher);
